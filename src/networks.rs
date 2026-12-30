use crate::{
    cache::PropertyNameCache,
    decode::{
        lookup_result_path_to_js, lookup_result_record_uncached_to_js, string_bytes_to_js,
        JsDecodeEnvGuard,
    },
    errors::{lookup_error, napi_error},
    VALUES_PER_HANDLE_SCOPE,
};
use arrayvec::ArrayString;
use maxminddb::{
    LookupResult, MaxMindDbError, Mmap, Reader as MaxMindReader, Within, WithinOptions, WithinStep,
};
use napi::{
    bindgen_prelude::{Array, Env, ToNapiValue, Unknown},
    Result,
};
use rustc_hash::FxHashMap;
use std::fmt::Write;

/// Search tree nodes that one step can visit before it pauses. The search for a
/// network in an ordinary database rarely needs this many.
const STEP_BUDGET: u64 = 256;

/// Pauses after which `nextPage()` returns to JavaScript. Together they are
/// about a million visits, which take a few milliseconds.
const PAUSES_PER_CALL: u32 = 4096;

pub(crate) enum NetworkIter<'de> {
    Mmap(Within<'de, Mmap>),
    Memory(Within<'de, Vec<u8>>),
}

macro_rules! dispatch_network_iter {
    ($iter:expr, $inner:ident => $body:expr) => {
        match $iter {
            Self::Mmap($inner) => $body,
            Self::Memory($inner) => $body,
        }
    };
}

impl<'de> NetworkIter<'de> {
    pub(crate) fn from_mmap(
        reader: &'de MaxMindReader<Mmap>,
        cidr: Option<ipnetwork::IpNetwork>,
        options: WithinOptions,
    ) -> std::result::Result<Self, MaxMindDbError> {
        within_iter(reader, cidr, options).map(Self::Mmap)
    }

    pub(crate) fn from_memory(
        reader: &'de MaxMindReader<Vec<u8>>,
        cidr: Option<ipnetwork::IpNetwork>,
        options: WithinOptions,
    ) -> std::result::Result<Self, MaxMindDbError> {
        within_iter(reader, cidr, options).map(Self::Memory)
    }

    fn step_to_js<'env>(
        &mut self,
        env: &'env Env,
        guard: &JsDecodeEnvGuard<'_>,
        page: &Array<'env>,
        shared_records: &mut Option<PageRecords>,
        path: Option<&[maxminddb::PathElement<'_>]>,
    ) -> Result<Step<'env>> {
        dispatch_network_iter!(self, iter => {
            Ok(match iter.next_with_budget(STEP_BUDGET).map_err(lookup_error)? {
                WithinStep::Item(lookup) => Step::Record(network_lookup_to_js(
                    env,
                    &lookup,
                    guard,
                    page,
                    shared_records,
                    path,
                )?),
                WithinStep::Paused => Step::Paused,
                WithinStep::Done => Step::Done,
            })
        })
    }
}

enum Step<'env> {
    Record(Unknown<'env>),
    Paused,
    Done,
}

/// Why a page has no more records.
pub(crate) enum PageEnd {
    /// The page reached its size limit.
    Full,
    /// The search used its budget. The next call continues it.
    Paused,
    /// There are no more networks.
    Done,
}

/// Finds records decoded earlier in the current page, so networks that share a
/// record also share one JavaScript value.
///
/// Networks are converted inside short-lived handle scopes, so a record's
/// handle does not outlive the scope that decoded it. The page keeps the records
/// alive instead. This maps each data-section offset to the first page entry
/// with that record. It is kept while a page is paused.
#[derive(Default)]
pub(crate) struct PageRecords(FxHashMap<usize, u32>);

impl PageRecords {
    fn get<'env>(&self, page: &Array<'env>, offset: usize) -> Result<Option<Unknown<'env>>> {
        let Some(&index) = self.0.get(&offset) else {
            return Ok(None);
        };
        page.get::<Array<'env>>(index)?
            .map(|pair| pair.get::<Unknown<'env>>(1))
            .transpose()?
            .flatten()
            .map(Some)
            .ok_or_else(|| napi_error("shared network record is missing"))
    }
}

fn within_iter<'de, S: AsRef<[u8]>>(
    reader: &'de MaxMindReader<S>,
    cidr: Option<ipnetwork::IpNetwork>,
    options: WithinOptions,
) -> std::result::Result<Within<'de, S>, MaxMindDbError> {
    match cidr {
        Some(cidr) => reader.within(cidr, options),
        None => reader.networks(options),
    }
}

fn network_lookup_to_js<'env, 'de, S: AsRef<[u8]>>(
    env: &'env Env,
    lookup: &LookupResult<'de, S>,
    guard: &JsDecodeEnvGuard<'_>,
    page: &Array<'env>,
    shared_records: &mut Option<PageRecords>,
    path: Option<&[maxminddb::PathElement<'_>]>,
) -> Result<Unknown<'env>> {
    let network = lookup.network().map_err(lookup_error)?;
    let mut network_string = ArrayString::<64>::new();
    write!(&mut network_string, "{network}")
        .map_err(|_| napi_error("network string exceeds expected length"))?;
    let network = string_bytes_to_js(env, network_string.as_bytes())?;
    let record =
        if let (Some(shared_records), Some(offset)) = (shared_records.as_mut(), lookup.offset()) {
            if let Some(record) = shared_records.get(page, offset)? {
                record
            } else {
                let record = network_record_to_js(env, lookup, guard, path)?;
                // The caller appends this network to the page.
                shared_records.0.insert(offset, page.len());
                record
            }
        } else {
            network_record_to_js(env, lookup, guard, path)?
        };
    let mut pair = env.create_array(2)?;
    pair.set(0, network)?;
    pair.set(1, record)?;
    pair.into_unknown(env)
}

/// Appends networks to `page` until it has `limit` entries, a long search
/// pauses, or there are no more networks.
pub(crate) fn collect_next_networks_page_to_js<'env, 'de>(
    env: &'env Env,
    iter: &mut NetworkIter<'de>,
    page: &mut Array<'env>,
    limit: u32,
    property_names: &mut PropertyNameCache,
    shared_records: &mut Option<PageRecords>,
    path: Option<&[maxminddb::PathElement<'_>]>,
) -> Result<PageEnd> {
    let guard = JsDecodeEnvGuard::enter(env.raw(), property_names);
    let mut count = page.len();
    let mut pauses = 0;
    let mut end = None;
    // Release the handles of converted networks once their pairs are stored in
    // `page`, so large pages do not keep every intermediate handle alive
    // until the call returns.
    while count < limit && end.is_none() {
        let chunk_end = limit.min(count.saturating_add(VALUES_PER_HANDLE_SCOPE as u32));
        env.run_in_scope(|| {
            while count < chunk_end {
                match iter.step_to_js(env, &guard, page, shared_records, path)? {
                    Step::Record(record) => {
                        page.set(count, record)?;
                        count += 1;
                    }
                    Step::Paused => {
                        pauses += 1;
                        if pauses == PAUSES_PER_CALL {
                            end = Some(PageEnd::Paused);
                            break;
                        }
                    }
                    Step::Done => {
                        end = Some(PageEnd::Done);
                        break;
                    }
                }
            }
            Ok(())
        })?;
    }
    Ok(end.unwrap_or(PageEnd::Full))
}

fn network_record_to_js<'env, S: AsRef<[u8]>>(
    env: &'env Env,
    lookup: &LookupResult<'_, S>,
    guard: &JsDecodeEnvGuard<'_>,
    path: Option<&[maxminddb::PathElement<'_>]>,
) -> Result<Unknown<'env>> {
    if let Some(path) = path {
        lookup_result_path_to_js(env, lookup, path, guard)
    } else {
        lookup_result_record_uncached_to_js(env, lookup, guard)
    }
}

pub(crate) fn make_within_options(
    include_aliased_networks: Option<bool>,
    include_networks_without_data: Option<bool>,
    skip_empty_values: Option<bool>,
) -> WithinOptions {
    let mut options = WithinOptions::default();
    if include_aliased_networks.unwrap_or(false) {
        options = options.include_aliased_networks();
    }
    if include_networks_without_data.unwrap_or(false) {
        options = options.include_networks_without_data();
    }
    if skip_empty_values.unwrap_or(false) {
        options = options.skip_empty_values();
    }
    options
}
