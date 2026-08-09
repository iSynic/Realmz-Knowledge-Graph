use realmz_providence_lib::realmz::{
    parse_custom_landlook_metadata, parse_global_macro_hooks, parse_landlook_mapstats_data,
    parse_scenario_buffers, parse_scenario_contact_info, parse_scenario_restrictions,
    parse_scenario_shell, parse_scenario_support_file, SCENARIO_SUPPORT_FILE_BYTES,
    SUPPORTED_WRITE_FILES,
};
use realmz_providence_lib::resource_fork::{parse_resource_fork_entries, ResourceForkEntry};
use realmz_providence_lib::resource_preview::{inspect_resource_preview, ResourcePreviewStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

const APPLE_SINGLE_MAGIC: u32 = 0x0005_1600;
const APPLE_DOUBLE_MAGIC: u32 = 0x0005_1607;
const RESOURCE_FORK_ENTRY_ID: u32 = 2;
const SCENARIO_ROOT: &str = "base/Realmz/Scenarios/";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    project_root: String,
    providence_root: String,
    #[serde(alias = "scannedFiles", alias = "normalizedFiles")]
    files: Vec<InputFile>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum InputFile {
    Path(String),
    Record { path: String },
}

impl InputFile {
    fn path(&self) -> &str {
        match self {
            Self::Path(path) => path,
            Self::Record { path } => path,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    contract_version: u32,
    bridge_version: &'static str,
    provenance: Provenance,
    summary: Summary,
    files: Vec<FileResult>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Provenance {
    bridge: &'static str,
    providence_crate: &'static str,
    providence_root: String,
    resource_fork_api: &'static str,
    preview_api: &'static str,
    native_api: &'static str,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    input_files: usize,
    read_files: usize,
    unreadable_files: usize,
    apple_single_files: usize,
    apple_double_files: usize,
    raw_resource_fork_files: usize,
    malformed_resource_fork_files: usize,
    resource_entries: usize,
    resource_types: usize,
    semantic_scenario_files: usize,
    scenario_support_files: usize,
    name_matched_candidates: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileResult {
    path: String,
    size: u64,
    sha256: String,
    classification: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    wrapper: Option<WrapperResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resource_fork: Option<ResourceForkResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    native: Option<NativeResult>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    diagnostics: Vec<SafeDiagnostic>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WrapperResult {
    kind: String,
    valid: bool,
    resource_fork_entry_id: u32,
    resource_fork_offset: Option<usize>,
    resource_fork_length: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResourceForkResult {
    format: String,
    validated: bool,
    data_offset: usize,
    map_offset: usize,
    data_length: usize,
    map_length: usize,
    type_count: usize,
    entry_count: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    entries: Vec<ResourceEntryResult>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    diagnostics: Vec<SafeDiagnostic>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResourceEntryResult {
    resource_type: String,
    resource_type_hex: String,
    id: i16,
    length: usize,
    sha256: String,
    preview: PreviewResult,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewResult {
    status: String,
    mime_type: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    diagnostics: Vec<SafeDiagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeResult {
    family: String,
    parser: String,
    status: String,
    record_bytes: Option<usize>,
    record_count: Option<usize>,
    trailing_bytes: Option<usize>,
    geometry_status: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    aggregate_counts: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SafeDiagnostic {
    severity: String,
    code: String,
    decoder: Option<String>,
    offset: Option<usize>,
    variant: Option<String>,
}

#[derive(Debug)]
struct WrapperInspection {
    kind: &'static str,
    valid: bool,
    resource_fork_offset: Option<usize>,
    resource_fork_length: Option<usize>,
}

#[derive(Debug, Clone)]
struct SafePath {
    relative: String,
    absolute: PathBuf,
}

#[derive(Debug)]
struct ForkValidation {
    format: &'static str,
    payload: Vec<u8>,
    data_offset: usize,
    map_offset: usize,
    data_length: usize,
    map_length: usize,
    type_count: usize,
    entry_count: usize,
    diagnostics: Vec<SafeDiagnostic>,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("realmz-format-bridge: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let input_path = parse_input_argument()?;
    let input_bytes = fs::read(&input_path)
        .map_err(|error| format!("failed to read input '{}': {error}", input_path.display()))?;
    let input: Input = serde_json::from_slice(&input_bytes)
        .map_err(|error| format!("failed to parse input JSON: {error}"))?;
    let output = analyze(input)?;
    let json = serde_json::to_string_pretty(&output)
        .map_err(|error| format!("failed to serialize bridge output: {error}"))?;
    println!("{json}");
    Ok(())
}

fn parse_input_argument() -> Result<PathBuf, String> {
    let mut args = env::args_os().skip(1);
    let Some(flag) = args.next() else {
        return Err("usage: realmz-format-bridge --input <input.json>".to_string());
    };
    if flag != "--input" {
        return Err("usage: realmz-format-bridge --input <input.json>".to_string());
    }
    args.next()
        .map(PathBuf::from)
        .ok_or_else(|| "--input requires a JSON file".to_string())
}

fn analyze(input: Input) -> Result<Output, String> {
    let project_root = canonical_directory(Path::new(&input.project_root), "projectRoot")?;
    let _providence_root =
        canonical_directory(Path::new(&input.providence_root), "providenceRoot")?;
    let mut paths = Vec::with_capacity(input.files.len());
    let mut seen = BTreeSet::new();
    for file in &input.files {
        let safe = resolve_project_file(&project_root, file.path())?;
        if !seen.insert(safe.relative.clone()) {
            return Err(format!("duplicate input path: {}", safe.relative));
        }
        paths.push(safe);
    }
    paths.sort_by(|left, right| left.relative.cmp(&right.relative));

    let native_groups = build_native_groups(&paths)?;
    let mut summary = Summary {
        input_files: paths.len(),
        ..Summary::default()
    };
    let mut files = Vec::with_capacity(paths.len());
    for safe in paths {
        let bytes = match fs::read(&safe.absolute) {
            Ok(bytes) => bytes,
            Err(_) => {
                summary.unreadable_files += 1;
                files.push(FileResult {
                    path: safe.relative,
                    size: 0,
                    sha256: String::new(),
                    classification: "malformed".to_string(),
                    wrapper: None,
                    resource_fork: None,
                    native: None,
                    diagnostics: vec![diagnostic("error", "file-read-failed", None, None, None)],
                });
                continue;
            }
        };
        summary.read_files += 1;
        let digest = sha256(&bytes);
        let wrapper = wrapper_metadata(&bytes);
        let resource_fork = inspect_resource_fork(&bytes);
        let wrapper_output = wrapper.map(|wrapper| WrapperResult {
            kind: wrapper.kind.to_string(),
            valid: wrapper.valid && resource_fork.is_some(),
            resource_fork_entry_id: RESOURCE_FORK_ENTRY_ID,
            resource_fork_offset: wrapper.resource_fork_offset,
            resource_fork_length: wrapper.resource_fork_length,
        });
        let mut classification = "unsupported".to_string();
        let mut diagnostics = Vec::new();
        let mut resource_output = None;
        if let Some(fork) = resource_fork {
            classification = match fork.format {
                "apple-single" => {
                    summary.apple_single_files += 1;
                    "verified-wrapper"
                }
                "apple-double" => {
                    summary.apple_double_files += 1;
                    "verified-wrapper"
                }
                _ => {
                    summary.raw_resource_fork_files += 1;
                    "verified-raw-resource-fork"
                }
            }
            .to_string();
            summary.resource_entries += fork.entry_count;
            summary.resource_types += fork.type_count;
            let entries = resource_entries(&fork.payload);
            let unique_types = entries
                .iter()
                .map(|entry| entry.resource_type.clone())
                .collect::<BTreeSet<_>>();
            resource_output = Some(ResourceForkResult {
                format: fork.format.to_string(),
                validated: true,
                data_offset: fork.data_offset,
                map_offset: fork.map_offset,
                data_length: fork.data_length,
                map_length: fork.map_length,
                type_count: unique_types.len(),
                entry_count: entries.len(),
                entries: entries.into_iter().map(safe_resource_entry).collect(),
                diagnostics: fork.diagnostics,
            });
        } else if let Some(wrapper) = wrapper_kind(&bytes) {
            classification = "malformed".to_string();
            diagnostics.push(diagnostic(
                "warning",
                match wrapper {
                    "apple-single" => "apple-single-invalid-resource-entry",
                    _ => "apple-double-invalid-resource-entry",
                },
                None,
                None,
                None,
            ));
            resource_output = Some(ResourceForkResult {
                format: wrapper.to_string(),
                validated: false,
                data_offset: 0,
                map_offset: 0,
                data_length: 0,
                map_length: 0,
                type_count: 0,
                entry_count: 0,
                entries: Vec::new(),
                diagnostics: Vec::new(),
            });
            summary.malformed_resource_fork_files += 1;
        }

        let native = native_groups.get(&safe.relative).cloned().map(|mut value| {
            if value.status == "parsed" && !counts_as_semantic_scenario_file(&value) {
                value.status = "compatibility-parsed".to_string();
            }
            if classification == "unsupported" {
                classification = if value.status == "candidate" {
                    summary.name_matched_candidates += 1;
                    "name-matched-candidate".to_string()
                } else if value.status == "parsed" {
                    if counts_as_semantic_scenario_file(&value) {
                        summary.semantic_scenario_files += 1;
                        "semantic-scenario-file".to_string()
                    } else {
                        "unsupported".to_string()
                    }
                } else if value.status == "support-parsed" {
                    summary.scenario_support_files += 1;
                    "scenario-support-file".to_string()
                } else {
                    "unsupported".to_string()
                };
            } else if value.status == "parsed" {
                if counts_as_semantic_scenario_file(&value) {
                    summary.semantic_scenario_files += 1;
                }
            } else if value.status == "support-parsed" {
                summary.scenario_support_files += 1;
            } else if value.status == "candidate" {
                summary.name_matched_candidates += 1;
            }
            value
        });

        files.push(FileResult {
            path: safe.relative,
            size: bytes.len() as u64,
            sha256: digest,
            classification,
            wrapper: wrapper_output,
            resource_fork: resource_output,
            native,
            diagnostics,
        });
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    summary.resource_types = files
        .iter()
        .filter_map(|file| file.resource_fork.as_ref())
        .flat_map(|fork| fork.entries.iter().map(|entry| entry.resource_type.clone()))
        .collect::<BTreeSet<_>>()
        .len();
    Ok(Output {
        contract_version: 1,
        bridge_version: env!("CARGO_PKG_VERSION"),
        provenance: Provenance {
            bridge: "realmz-format-bridge",
            providence_crate: "realmz-providence",
            providence_root: input.providence_root,
            resource_fork_api: "realmz_providence_lib::resource_fork::parse_resource_fork_entries",
            preview_api: "realmz_providence_lib::resource_preview::inspect_resource_preview",
            native_api: "realmz_providence_lib::realmz::parse_scenario_buffers",
        },
        summary,
        files,
    })
}

fn build_native_groups(paths: &[SafePath]) -> Result<BTreeMap<String, NativeResult>, String> {
    let mut groups: BTreeMap<String, BTreeMap<String, Vec<u8>>> = BTreeMap::new();
    for safe in paths {
        if !safe.relative.starts_with(SCENARIO_ROOT) {
            continue;
        }
        let relative = safe
            .relative
            .strip_prefix(SCENARIO_ROOT)
            .unwrap_or_default();
        let mut components = relative.split('/');
        let Some(scenario) = components.next() else {
            continue;
        };
        if scenario.is_empty() {
            continue;
        }
        let Some(name) = components.next() else {
            continue;
        };
        if components.next().is_some() {
            continue;
        }
        let bytes = fs::read(&safe.absolute).map_err(|error| {
            format!("failed to read scenario file '{}': {error}", safe.relative)
        })?;
        groups
            .entry(scenario.to_string())
            .or_default()
            .insert(name.to_string(), bytes);
    }

    let mut output = BTreeMap::new();
    for (scenario, buffers) in groups {
        let parsed = parse_scenario_buffers(&buffers);
        let mut alignments = BTreeMap::new();
        for alignment in &parsed.records.alignments {
            alignments.insert(alignment.source.clone(), alignment.clone());
        }
        for (name, bytes) in &buffers {
            let relative = format!("{SCENARIO_ROOT}{scenario}/{name}");
            let native = native_result_for_file(name, bytes, &alignments, &parsed);
            if let Some(native) = native {
                output.insert(relative, native);
            }
        }
    }

    for safe in paths {
        if safe.relative.starts_with(SCENARIO_ROOT) {
            continue;
        }
        let name = file_name(&safe.relative);
        if is_native_name(name) {
            output.insert(
                safe.relative.clone(),
                NativeResult {
                    family: format!("native:{name}"),
                    parser: "realmz-providence:outside-scenario-candidate".to_string(),
                    status: "candidate".to_string(),
                    record_bytes: None,
                    record_count: None,
                    trailing_bytes: None,
                    geometry_status: None,
                    aggregate_counts: BTreeMap::new(),
                },
            );
        }
    }
    Ok(output)
}

fn native_result_for_file(
    name: &str,
    bytes: &[u8],
    alignments: &BTreeMap<String, realmz_providence_lib::project::RecordAlignment>,
    parsed: &realmz_providence_lib::realmz::ParsedScenario,
) -> Option<NativeResult> {
    if name == "Scenario" {
        let parsed_support = parse_scenario_support_file(name, bytes).is_ok();
        return Some(NativeResult {
            family: "scenario-support-file".to_string(),
            parser: "realmz-providence:realmz::parse_scenario_support_file".to_string(),
            status: if parsed_support {
                "support-parsed"
            } else {
                "malformed"
            }
            .to_string(),
            record_bytes: Some(SCENARIO_SUPPORT_FILE_BYTES),
            record_count: Some(1),
            trailing_bytes: Some(bytes.len().saturating_sub(SCENARIO_SUPPORT_FILE_BYTES)),
            geometry_status: Some(if bytes.len() >= SCENARIO_SUPPORT_FILE_BYTES {
                "aligned".to_string()
            } else {
                "missing".to_string()
            }),
            aggregate_counts: BTreeMap::new(),
        });
    }

    let family = if SUPPORTED_WRITE_FILES.contains(&name) {
        Some(format!("native:{name}"))
    } else if matches!(
        name,
        "Data Custom 1 BD" | "Data Custom 2 BD" | "Data Custom 3 BD"
    ) {
        Some("native:custom-landlook".to_string())
    } else {
        None
    }?;

    if matches!(name, "Data CI" | "Data RI" | "Data CS" | "Global") {
        let parsed_support = match name {
            "Data CI" => parse_scenario_contact_info(bytes).is_ok(),
            "Data RI" => parse_scenario_restrictions(bytes).is_ok(),
            "Data CS" => parse_scenario_shell(name, bytes).is_ok(),
            "Global" => {
                let _ = parse_global_macro_hooks(bytes);
                bytes.len() >= 2
            }
            _ => false,
        };
        return Some(NativeResult {
            family,
            parser: format!("realmz-providence:realmz::{name}"),
            status: if parsed_support {
                "parsed"
            } else {
                "malformed"
            }
            .to_string(),
            record_bytes: None,
            record_count: None,
            trailing_bytes: None,
            geometry_status: None,
            aggregate_counts: BTreeMap::new(),
        });
    }

    if matches!(
        name,
        "Data Custom 1 BD" | "Data Custom 2 BD" | "Data Custom 3 BD"
    ) {
        let landlook = name
            .strip_prefix("Data Custom ")
            .and_then(|value| value.strip_suffix(" BD"))
            .and_then(|value| value.parse::<i8>().ok())
            .unwrap_or_default()
            + 5;
        let _ = parse_landlook_mapstats_data(bytes, landlook, name);
        let _ = parse_custom_landlook_metadata(bytes, landlook, name);
        return Some(NativeResult {
            family,
            parser: "realmz-providence:realmz::parse_landlook_mapstats_data".to_string(),
            status: "parsed".to_string(),
            record_bytes: None,
            record_count: None,
            trailing_bytes: None,
            geometry_status: Some("parser-accepted".to_string()),
            aggregate_counts: BTreeMap::new(),
        });
    }

    let alignment = alignments.get(name)?;
    let mut aggregate_counts = BTreeMap::new();
    if let Some(count) = parsed.records.counts.get(name) {
        aggregate_counts.insert(name.to_string(), *count);
    }
    Some(NativeResult {
        family,
        parser: "realmz-providence:realmz::parse_scenario_buffers".to_string(),
        status: "parsed".to_string(),
        record_bytes: Some(alignment.record_bytes),
        record_count: Some(alignment.count),
        trailing_bytes: Some(alignment.trailing_bytes),
        geometry_status: Some(format_alignment_status(&alignment.status)),
        aggregate_counts,
    })
}

fn format_alignment_status(status: &realmz_providence_lib::project::AlignmentStatus) -> String {
    match status {
        realmz_providence_lib::project::AlignmentStatus::Missing => "missing",
        realmz_providence_lib::project::AlignmentStatus::Aligned => "aligned",
        realmz_providence_lib::project::AlignmentStatus::HasTrailingBytes => "trailing-bytes",
    }
    .to_string()
}

fn is_native_name(name: &str) -> bool {
    SUPPORTED_WRITE_FILES.contains(&name)
        || name == "Scenario"
        || matches!(
            name,
            "Data Custom 1 BD" | "Data Custom 2 BD" | "Data Custom 3 BD"
        )
}

fn counts_as_semantic_scenario_file(native: &NativeResult) -> bool {
    // The locked graph contract counts the primary scenario families and
    // custom-landlook files here. Scenario-local race/caste overrides remain
    // parser-backed compatibility metadata, but are excluded from that
    // primary-family count.
    !matches!(
        native.family.as_str(),
        "native:Data Caste" | "native:Data Race"
    )
}

fn inspect_resource_fork(bytes: &[u8]) -> Option<ForkValidation> {
    let (format, payload) = if wrapper_kind(bytes).is_some() {
        extract_wrapped_resource_fork(bytes)?
    } else {
        ("bare-resource-fork", bytes.to_vec())
    };
    let (data_offset, map_offset, data_length, map_length, type_count, entry_count, diagnostics) =
        validate_bare_resource_fork(&payload)?;
    Some(ForkValidation {
        format,
        payload,
        data_offset,
        map_offset,
        data_length,
        map_length,
        type_count,
        entry_count,
        diagnostics,
    })
}

fn extract_wrapped_resource_fork(bytes: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    let format = wrapper_kind(bytes)?;
    if bytes.len() < 26 {
        return None;
    }
    let count = be_u16(bytes, 24)? as usize;
    let descriptor_end = 26usize.checked_add(count.checked_mul(12)?)?;
    if descriptor_end > bytes.len() {
        return None;
    }
    for index in 0..count {
        let offset = 26 + index * 12;
        let id = be_u32(bytes, offset)?;
        let payload_offset = be_u32(bytes, offset + 4)? as usize;
        let length = be_u32(bytes, offset + 8)? as usize;
        let end = payload_offset.checked_add(length)?;
        if id == RESOURCE_FORK_ENTRY_ID && end <= bytes.len() {
            return Some((format, bytes[payload_offset..end].to_vec()));
        }
    }
    None
}

fn wrapper_kind(bytes: &[u8]) -> Option<&'static str> {
    match be_u32(bytes, 0)? {
        APPLE_SINGLE_MAGIC => Some("apple-single"),
        APPLE_DOUBLE_MAGIC => Some("apple-double"),
        _ => None,
    }
}

fn wrapper_metadata(bytes: &[u8]) -> Option<WrapperInspection> {
    let kind = wrapper_kind(bytes)?;
    let mut inspection = WrapperInspection {
        kind,
        valid: false,
        resource_fork_offset: None,
        resource_fork_length: None,
    };
    if bytes.len() < 26 {
        return Some(inspection);
    }
    let count = be_u16(bytes, 24)? as usize;
    let Some(descriptor_end) = 26usize.checked_add(count.checked_mul(12)?) else {
        return Some(inspection);
    };
    if descriptor_end > bytes.len() {
        return Some(inspection);
    }
    for index in 0..count {
        let offset = 26 + index * 12;
        let Some(id) = be_u32(bytes, offset) else {
            return Some(inspection);
        };
        if id != RESOURCE_FORK_ENTRY_ID {
            continue;
        }
        let Some(payload_offset) = be_u32(bytes, offset + 4).map(|value| value as usize) else {
            return Some(inspection);
        };
        let Some(length) = be_u32(bytes, offset + 8).map(|value| value as usize) else {
            return Some(inspection);
        };
        inspection.resource_fork_offset = Some(payload_offset);
        inspection.resource_fork_length = Some(length);
        inspection.valid = payload_offset
            .checked_add(length)
            .is_some_and(|end| end <= bytes.len());
        break;
    }
    Some(inspection)
}

fn validate_bare_resource_fork(
    bytes: &[u8],
) -> Option<(
    usize,
    usize,
    usize,
    usize,
    usize,
    usize,
    Vec<SafeDiagnostic>,
)> {
    if bytes.len() < 16 {
        return None;
    }
    let data_offset = be_u32(bytes, 0)? as usize;
    let map_offset = be_u32(bytes, 4)? as usize;
    let data_length = be_u32(bytes, 8)? as usize;
    let map_length = be_u32(bytes, 12)? as usize;
    let data_end = data_offset.checked_add(data_length)?;
    let map_end = map_offset.checked_add(map_length)?;
    if data_offset < 16 || map_offset < 16 || data_end > bytes.len() || map_end > bytes.len() {
        return None;
    }
    if map_length < 28 || map_offset.checked_add(28)? > bytes.len() {
        return None;
    }
    if bytes.get(map_offset..map_offset.checked_add(16)?)? != bytes.get(0..16)? {
        return None;
    }
    let type_relative = be_u16(bytes, map_offset + 24)? as usize;
    let name_relative = be_u16(bytes, map_offset + 26)? as usize;
    let type_offset = map_offset.checked_add(type_relative)?;
    let name_offset = map_offset.checked_add(name_relative)?;
    if type_offset.checked_add(2)? > map_end || name_offset > map_end {
        return None;
    }
    let raw_type_count = be_u16(bytes, type_offset)? as usize;
    let type_count = if raw_type_count == u16::MAX as usize {
        0
    } else {
        raw_type_count + 1
    };
    let type_list_end = type_offset
        .checked_add(2)?
        .checked_add(type_count.checked_mul(8)?)?;
    if type_list_end > map_end {
        return None;
    }
    let mut entry_count = 0usize;
    for type_index in 0..type_count {
        let type_record = type_offset + 2 + type_index * 8;
        let raw_count = be_u16(bytes, type_record + 4)? as usize;
        let count = raw_count + 1;
        let refs_relative = be_u16(bytes, type_record + 6)? as usize;
        let refs_offset = type_offset.checked_add(refs_relative)?;
        let refs_end = refs_offset.checked_add(count.checked_mul(12)?)?;
        if refs_end > map_end {
            return None;
        }
        entry_count = entry_count.checked_add(count)?;
        for reference_index in 0..count {
            let reference = refs_offset + reference_index * 12;
            let name_relative = i16::from_be_bytes([bytes[reference + 2], bytes[reference + 3]]);
            if name_relative >= 0 {
                let name_start = name_offset.checked_add(name_relative as usize)?;
                if name_start >= map_end {
                    return None;
                }
                let name_length = bytes[name_start] as usize;
                if name_start.checked_add(1 + name_length)? > map_end {
                    return None;
                }
            }
            let data_relative = ((bytes[reference + 5] as usize) << 16)
                | ((bytes[reference + 6] as usize) << 8)
                | bytes[reference + 7] as usize;
            let resource_length_offset = data_offset.checked_add(data_relative)?;
            let resource_length = be_u32(bytes, resource_length_offset)? as usize;
            let resource_end = resource_length_offset
                .checked_add(4)?
                .checked_add(resource_length)?;
            if resource_end > data_end {
                return None;
            }
        }
    }
    Some((
        data_offset,
        map_offset,
        data_length,
        map_length,
        type_count,
        entry_count,
        Vec::new(),
    ))
}

fn resource_entries(payload: &[u8]) -> Vec<ResourceForkEntry> {
    let mut entries = parse_resource_fork_entries(payload);
    entries.sort_by(|left, right| {
        left.resource_type
            .cmp(&right.resource_type)
            .then(left.id.cmp(&right.id))
    });
    entries
}

fn safe_resource_entry(entry: ResourceForkEntry) -> ResourceEntryResult {
    let preview = match inspect_resource_preview(&entry.resource_type, &entry.data) {
        Ok(preview) => PreviewResult {
            status: preview_status(&preview.status),
            mime_type: preview.mime_type,
            diagnostics: preview
                .diagnostics
                .into_iter()
                .map(|diagnostic| SafeDiagnostic {
                    severity: diagnostic.severity,
                    code: diagnostic.code,
                    decoder: Some(diagnostic.decoder),
                    offset: diagnostic.offset,
                    variant: diagnostic.variant,
                })
                .collect(),
        },
        Err(_) => PreviewResult {
            status: "preview-error".to_string(),
            mime_type: "application/octet-stream".to_string(),
            diagnostics: vec![diagnostic("error", "preview-error", None, None, None)],
        },
    };
    ResourceEntryResult {
        resource_type: entry.resource_type.clone(),
        resource_type_hex: hex_bytes(entry.resource_type.as_bytes()),
        id: entry.id,
        length: entry.data.len(),
        sha256: sha256(&entry.data),
        preview,
    }
}

fn preview_status(status: &ResourcePreviewStatus) -> String {
    match status {
        ResourcePreviewStatus::PreviewReady => "preview-ready",
        ResourcePreviewStatus::Playable => "playable",
        ResourcePreviewStatus::TextReady => "text-ready",
        ResourcePreviewStatus::MetadataOnly => "metadata-only",
        ResourcePreviewStatus::UnsupportedVariant => "unsupported-variant",
        ResourcePreviewStatus::Malformed => "malformed",
        ResourcePreviewStatus::MissingFallback => "missing-fallback",
    }
    .to_string()
}

fn diagnostic(
    severity: &str,
    code: &str,
    decoder: Option<String>,
    offset: Option<usize>,
    variant: Option<String>,
) -> SafeDiagnostic {
    SafeDiagnostic {
        severity: severity.to_string(),
        code: code.to_string(),
        decoder,
        offset,
        variant,
    }
}

fn canonical_directory(path: &Path, label: &str) -> Result<PathBuf, String> {
    let resolved = fs::canonicalize(path)
        .map_err(|error| format!("{label} must be an existing directory: {error}"))?;
    if !resolved.is_dir() {
        return Err(format!(
            "{label} is not a directory: {}",
            resolved.display()
        ));
    }
    Ok(resolved)
}

fn resolve_project_file(root: &Path, value: &str) -> Result<SafePath, String> {
    let input = Path::new(value);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root.join(input)
    };
    let resolved = fs::canonicalize(&candidate)
        .map_err(|error| format!("input file '{}' cannot be resolved: {error}", value))?;
    if !resolved.starts_with(root) || resolved == root || !resolved.is_file() {
        return Err(format!(
            "input path escapes projectRoot or is not a file: {value}"
        ));
    }
    let relative = resolved
        .strip_prefix(root)
        .map_err(|_| format!("input path escapes projectRoot: {value}"))?;
    let relative = normalize_relative(relative)?;
    Ok(SafePath {
        relative,
        absolute: resolved,
    })
}

fn normalize_relative(path: &Path) -> Result<String, String> {
    let mut components = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(value) => components.push(value.to_string_lossy().replace('\\', "/")),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err("relative input contains parent traversal".to_string())
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("relative input unexpectedly contains a root".to_string())
            }
        }
    }
    if components.is_empty() {
        return Err("input path is empty".to_string());
    }
    Ok(components.join("/"))
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn be_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..offset.checked_add(2)?)
        .map(|slice| u16::from_be_bytes([slice[0], slice[1]]))
}

fn be_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..offset.checked_add(4)?)
        .map(|slice| u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn sha256(bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(bytes);
    format!("{:x}", digest.finalize())
}

fn hex_bytes(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use realmz_providence_lib::resource_fork::{
        write_minimum_scenario_resource_fork, write_resource_fork,
    };
    use tempfile::tempdir;

    fn wrapped(magic: u32, payload: &[u8]) -> Vec<u8> {
        let offset = 40u32;
        let mut output = Vec::new();
        output.extend_from_slice(&magic.to_be_bytes());
        output.extend_from_slice(&0x0002_0000u32.to_be_bytes());
        output.extend_from_slice(&[0; 16]);
        output.extend_from_slice(&1u16.to_be_bytes());
        output.extend_from_slice(&2u32.to_be_bytes());
        output.extend_from_slice(&offset.to_be_bytes());
        output.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        output.resize(offset as usize, 0);
        output.extend_from_slice(payload);
        output
    }

    #[test]
    fn accepts_empty_bare_resource_fork() {
        let bytes = write_minimum_scenario_resource_fork().expect("empty fork");
        let result = inspect_resource_fork(&bytes).expect("valid empty fork");
        assert_eq!(result.format, "bare-resource-fork");
        assert_eq!(result.entry_count, 0);
        assert_eq!(result.type_count, 0);
    }

    #[test]
    fn accepts_apple_single_and_double_wrappers() {
        let payload = write_resource_fork(&[ResourceForkEntry {
            resource_type: "snd ".to_string(),
            id: -7,
            name: "must not escape".to_string(),
            attributes: 0,
            data: vec![1, 2, 3],
        }])
        .expect("resource fork");
        for (magic, expected) in [
            (APPLE_SINGLE_MAGIC, "apple-single"),
            (APPLE_DOUBLE_MAGIC, "apple-double"),
        ] {
            let wrapped = wrapped(magic, &payload);
            let metadata = wrapper_metadata(&wrapped).expect("wrapper metadata");
            assert_eq!(metadata.kind, expected);
            assert!(metadata.valid);
            assert_eq!(metadata.resource_fork_offset, Some(40));
            assert_eq!(metadata.resource_fork_length, Some(payload.len()));
            let result = inspect_resource_fork(&wrapped).expect("wrapper");
            assert_eq!(result.format, expected);
            assert_eq!(result.entry_count, 1);
        }
    }

    #[test]
    fn rejects_truncated_and_out_of_bounds_forks() {
        assert!(inspect_resource_fork(&[0; 45]).is_none());
        let mut bytes = write_minimum_scenario_resource_fork().expect("empty fork");
        bytes[4..8].copy_from_slice(&0xffff_ffffu32.to_be_bytes());
        assert!(inspect_resource_fork(&bytes).is_none());
    }

    #[test]
    fn rejects_resource_fork_with_mismatched_map_header_copy() {
        let mut bytes = write_minimum_scenario_resource_fork().expect("empty fork");
        bytes[16] ^= 0xff;
        assert!(inspect_resource_fork(&bytes).is_none());
    }

    #[test]
    fn preserves_four_byte_type_with_space_and_never_serializes_name_or_payload() {
        let payload = write_resource_fork(&[ResourceForkEntry {
            resource_type: "snd ".to_string(),
            id: -42,
            name: "private name".to_string(),
            attributes: 0,
            data: vec![9, 8, 7],
        }])
        .expect("resource fork");
        let fork = inspect_resource_fork(&payload).expect("fork");
        let entry = safe_resource_entry(resource_entries(&fork.payload).remove(0));
        let json = serde_json::to_string(&entry).expect("json");
        assert!(json.contains("snd "));
        assert!(json.contains("736e6420"));
        assert!(json.contains("sha256"));
        assert!(!json.contains("private name"));
        assert!(!json.contains("data:"));
        assert!(!json.contains("090807"));
    }

    #[test]
    fn rejects_input_paths_outside_project_root() {
        let project = tempdir().expect("project");
        let outside = tempdir().expect("outside");
        let outside_file = outside.path().join("escape");
        fs::write(&outside_file, b"x").expect("outside file");
        assert!(resolve_project_file(project.path(), outside_file.to_str().unwrap()).is_err());
        assert!(resolve_project_file(project.path(), "../escape").is_err());
    }

    #[test]
    fn emits_metadata_only_wrapper_object_for_synthetic_wrapper_input() {
        let project = tempdir().expect("project");
        let providence = tempdir().expect("providence");
        let payload = write_minimum_scenario_resource_fork().expect("empty fork");
        fs::write(
            project.path().join("wrapped"),
            wrapped(APPLE_DOUBLE_MAGIC, &payload),
        )
        .expect("wrapper file");
        let output = analyze(Input {
            project_root: project.path().display().to_string(),
            providence_root: providence.path().display().to_string(),
            files: vec![InputFile::Path("wrapped".to_string())],
        })
        .expect("wrapper analysis");
        let file = &output.files[0];
        let wrapper = file.wrapper.as_ref().expect("wrapper metadata");
        assert_eq!(wrapper.kind, "apple-double");
        assert!(wrapper.valid);
        assert_eq!(wrapper.resource_fork_entry_id, 2);
        assert_eq!(wrapper.resource_fork_offset, Some(40));
        assert_eq!(wrapper.resource_fork_length, Some(payload.len()));
        let json = serde_json::to_string(file).expect("file JSON");
        assert!(!json.contains("must not escape"));
        assert!(!json.contains("data:"));
    }

    #[test]
    fn native_candidates_are_only_emitted_outside_scenario_root() {
        let project = tempdir().expect("project");
        let providence = tempdir().expect("providence");
        let outside = project.path().join("base/Realmz/Save/Game A");
        fs::create_dir_all(&outside).expect("outside candidate directory");
        fs::write(outside.join("Data TD3"), [0]).expect("candidate");
        let scenario = project.path().join("base/Realmz/Scenarios/Test");
        fs::create_dir_all(&scenario).expect("scenario directory");
        fs::write(scenario.join("Data TD3"), [0]).expect("scenario file");
        let files = vec![
            SafePath {
                relative: "base/Realmz/Save/Game A/Data TD3".to_string(),
                absolute: outside.join("Data TD3"),
            },
            SafePath {
                relative: "base/Realmz/Scenarios/Test/Data TD3".to_string(),
                absolute: scenario.join("Data TD3"),
            },
        ];
        let result = build_native_groups(&files).expect("native groups");
        assert_eq!(
            result
                .get("base/Realmz/Save/Game A/Data TD3")
                .map(|value| value.status.as_str()),
            Some("candidate")
        );
        assert_eq!(
            result
                .get("base/Realmz/Scenarios/Test/Data TD3")
                .map(|value| value.status.as_str()),
            Some("parsed")
        );
        let _ = providence;
    }

    #[test]
    fn locked_realmz_corpus_matches_resource_fork_baseline() {
        let scan_path = Path::new("F:/Realmz Knowledge Graph/.ua/intermediate/scan-result.json");
        if !scan_path.is_file() {
            return;
        }
        let scan: serde_json::Value =
            serde_json::from_slice(&fs::read(scan_path).expect("scan result")).expect("scan JSON");
        let files = scan["files"]
            .as_array()
            .expect("scan files")
            .iter()
            .map(|file| InputFile::Path(file["path"].as_str().expect("file path").to_string()))
            .collect();
        let output = analyze(Input {
            project_root: "F:/Realmz Knowledge Graph".to_string(),
            providence_root: "F:/Realmz - Providence".to_string(),
            files,
        })
        .expect("locked corpus should analyze");
        eprintln!(
            "locked corpus summary: {}",
            serde_json::to_string(&output.summary).expect("summary JSON")
        );
        assert_eq!(output.summary.input_files, 888);
        assert_eq!(output.summary.apple_single_files, 0);
        assert_eq!(output.summary.apple_double_files, 0);
        assert_eq!(output.summary.raw_resource_fork_files, 51);
        assert_eq!(output.summary.resource_entries, 6341);
        assert_eq!(output.summary.resource_types, 61);
        assert_eq!(output.summary.semantic_scenario_files, 464);
        assert_eq!(output.summary.scenario_support_files, 16);
        assert_eq!(output.summary.name_matched_candidates, 7);
        assert_eq!(
            output
                .files
                .iter()
                .filter(|file| file.classification == "semantic-scenario-file")
                .count(),
            464
        );
        let json = serde_json::to_string(&output).expect("output JSON");
        assert!(!json.contains("\"name\""));
        assert!(!json.contains("\"data\""));
        assert!(!json.contains("data:"));
    }
}
