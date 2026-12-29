//! Bazis-Mebelshchik XML and furniture cutlist CSV parsers.

use crate::error::{FormatError, FormatResult};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use quick_xml::Reader;
use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};

use crate::sanitize::{is_finite, round2, round3, safe_inspect_io_error};
use crate::types::{FurniturePanelSummary, Summary};

use super::{
    ERR_NOT_CUTLIST_CSV, MAX_BAZIS_CSV_ROWS, MAX_BAZIS_DEPTH, MAX_BAZIS_EXPANDED_BYTES,
    MAX_BAZIS_PANEL_QTY, MAX_BAZIS_PANELS, MAX_BAZIS_SINGLE_STRING, MAX_BAZIS_SOURCE_BYTES,
    MAX_BAZIS_XML_NODES, compute_edge_length_m, finalize_furniture_summary, guess_decor_color,
    infer_edge_sides, infer_grain, layout_flat_panels, validate_bazis_panel_strings,
};

#[derive(Debug, Clone)]
pub struct CutlistRow {
    pub name: String,
    pub dim_a: f64,
    pub dim_b: f64,
    pub qty: usize,
    pub thickness_mm: f64,
    pub decor: String,
    pub edge_banding: String,
    pub note: String,
}

fn parse_csv_records(text: &str, sep: u8) -> Vec<Vec<String>> {
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(sep)
        .flexible(true)
        .has_headers(false)
        .from_reader(text.as_bytes());
    let mut strict = Vec::new();
    let mut ok = true;
    for rec in rdr.records() {
        if let Ok(r) = rec {
            strict.push(r.iter().map(ToOwned::to_owned).collect());
        } else {
            ok = false;
            break;
        }
    }
    if ok {
        return strict;
    }
    parse_csv_lazy_quotes(text, sep as char)
}

fn parse_csv_lazy_quotes(text: &str, sep: char) -> Vec<Vec<String>> {
    let mut records: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    let _ = chars.next();
                    field.push('"');
                } else if matches!(chars.peek(), None | Some('\r' | '\n'))
                    || chars.peek() == Some(&sep)
                {
                    in_quotes = false;
                } else {
                    field.push('"');
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == sep {
            row.push(std::mem::take(&mut field));
        } else if c == '\r' {
            if chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            row.push(std::mem::take(&mut field));
            if row.len() == 1 && row[0].is_empty() {
                row.clear();
            } else {
                records.push(std::mem::take(&mut row));
            }
        } else if c == '\n' {
            row.push(std::mem::take(&mut field));
            if row.len() == 1 && row[0].is_empty() {
                row.clear();
            } else {
                records.push(std::mem::take(&mut row));
            }
        } else {
            field.push(c);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        records.push(row);
    }
    records
}

fn parse_num_mm(raw: &str) -> f64 {
    let replaced = raw.trim().replace(',', ".");
    let trimmed = replaced.strip_suffix("мм").unwrap_or(&replaced);
    let trimmed = trimmed.strip_suffix("mm").unwrap_or(trimmed).trim();
    match trimmed.parse::<f64>() {
        Ok(v) if is_finite(v) => v,
        _ => 0.0,
    }
}

#[allow(clippy::too_many_lines, clippy::cast_possible_truncation)]
pub fn parse_furniture_csv_bytes(data: &[u8]) -> FormatResult<Vec<CutlistRow>> {
    if data.len() > MAX_BAZIS_SOURCE_BYTES {
        return Err(FormatError::from(format!(
            "cutlist CSV exceeds {} MiB size limit",
            MAX_BAZIS_SOURCE_BYTES >> 20
        )));
    }
    let raw_text = String::from_utf8_lossy(data);
    let text = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
    let first_line = text.split('\n').next().unwrap_or(text);
    let sep = if first_line.contains(';')
        && first_line.matches(';').count() >= first_line.matches(',').count()
    {
        b';'
    } else if first_line.matches('\t').count() > first_line.matches(',').count() {
        b'\t'
    } else {
        b','
    };

    let records = parse_csv_records(text, sep);
    if records.len() < 2 {
        return Err(FormatError::from("CSV has no data rows".to_owned()));
    }

    let mut header_idx: Option<usize> = None;
    let (
        mut col_name,
        mut col_a,
        mut col_b,
        mut col_qty,
        mut col_thick,
        mut col_decor,
        mut col_edge,
        mut col_note,
    ) = (None, None, None, None, None, None, None, None);

    for (row_idx, rec) in records.iter().take(6).enumerate() {
        let (
            mut c_name,
            mut c_a,
            mut c_b,
            mut c_qty,
            mut c_thick,
            mut c_decor,
            mut c_edge,
            mut c_note,
        ) = (None, None, None, None, None, None, None, None);
        for (i, raw) in rec.iter().enumerate() {
            let h = raw.trim().to_lowercase();
            if c_name.is_none()
                && (h.contains("детал")
                    || h.contains("панел")
                    || h.contains("наимен")
                    || matches!(h.as_str(), "name" | "part" | "panel"))
            {
                c_name = Some(i);
            } else if c_a.is_none()
                && (h.starts_with("а ")
                    || h == "а"
                    || h.contains("длина")
                    || h.contains("length")
                    || matches!(h.as_str(), "l" | "x"))
            {
                c_a = Some(i);
            } else if c_b.is_none()
                && (h.starts_with("б ")
                    || h == "б"
                    || h.contains("ширина")
                    || h.contains("высота")
                    || h.contains("width")
                    || matches!(h.as_str(), "w" | "y"))
            {
                c_b = Some(i);
            } else if c_qty.is_none()
                && (h.contains("колич")
                    || h.contains("кол-во")
                    || h == "шт"
                    || h.contains("qty")
                    || h.contains("count"))
            {
                c_qty = Some(i);
            } else if c_thick.is_none()
                && (h.contains("толщин") || h.contains("thick") || matches!(h.as_str(), "t" | "s"))
            {
                c_thick = Some(i);
            } else if c_decor.is_none()
                && (h.contains("декор")
                    || h.contains("материал")
                    || h.contains("цвет")
                    || h.contains("material")
                    || h.contains("decor"))
            {
                c_decor = Some(i);
            } else if c_edge.is_none()
                && (h.contains("кром") || h.contains("edge") || h.contains("band"))
            {
                c_edge = Some(i);
            } else if c_note.is_none()
                && (h.contains("примеч") || h.contains("коммент") || h.contains("note"))
            {
                c_note = Some(i);
            }
        }
        if c_name.is_some()
            && c_a.is_some()
            && c_b.is_some()
            && (c_thick.is_some() || c_decor.is_some() || c_edge.is_some())
        {
            header_idx = Some(row_idx);
            col_name = c_name;
            col_a = c_a;
            col_b = c_b;
            col_qty = c_qty;
            col_thick = c_thick;
            col_decor = c_decor;
            col_edge = c_edge;
            col_note = c_note;
            break;
        }
    }

    let Some(hdr_idx) = header_idx else {
        return Err(FormatError::from(ERR_NOT_CUTLIST_CSV));
    };
    let get_cell = |rec: &[String], idx: Option<usize>| -> String {
        idx.and_then(|i| rec.get(i))
            .map_or_default(|s| s.trim().to_owned())
    };

    let mut rows = Vec::new();
    let mut expanded_panels = 0_usize;
    let mut expanded_bytes = 0_usize;
    for rec in &records[hdr_idx + 1..] {
        if rows.len() >= MAX_BAZIS_CSV_ROWS {
            return Err(FormatError::from(format!(
                "cutlist CSV exceeds maximum row limit ({MAX_BAZIS_CSV_ROWS})"
            )));
        }
        let name = get_cell(rec, col_name);
        let a = parse_num_mm(&get_cell(rec, col_a));
        let b = parse_num_mm(&get_cell(rec, col_b));
        if name.is_empty() || a <= 0.0 || b <= 0.0 {
            continue;
        }
        let mut qty = 1_usize;
        if col_qty.is_some() {
            let raw_qty = get_cell(rec, col_qty);
            if !raw_qty.is_empty() {
                let q = parse_num_mm(&raw_qty).round() as i64;
                if q <= 0
                    || usize::try_from(q)
                        .ok()
                        .is_none_or(|v| v > MAX_BAZIS_PANEL_QTY)
                {
                    return Err(FormatError::from(format!(
                        "cutlist panel quantity {q} exceeds allowed range 1..{MAX_BAZIS_PANEL_QTY}"
                    )));
                }
                qty = usize::try_from(q).unwrap_or(1);
            }
        }
        expanded_panels = expanded_panels.saturating_add(qty);
        if expanded_panels > MAX_BAZIS_PANELS {
            return Err(FormatError::from(format!(
                "cutlist CSV exceeds maximum expanded panel limit ({MAX_BAZIS_PANELS})"
            )));
        }
        let mut thick = 16.0_f64;
        if col_thick.is_some() {
            let t = parse_num_mm(&get_cell(rec, col_thick));
            if t > 0.0 && t <= 200.0 {
                thick = t;
            }
        }
        let decor = get_cell(rec, col_decor);
        let edge = get_cell(rec, col_edge);
        let note = get_cell(rec, col_note);
        validate_bazis_panel_strings(&name, &decor, &decor, &edge, &note)?;
        expanded_bytes = expanded_bytes
            .saturating_add(qty.saturating_mul(name.len() + decor.len() + edge.len() + note.len()));
        if expanded_bytes > MAX_BAZIS_EXPANDED_BYTES {
            return Err(FormatError::from(format!(
                "cutlist CSV exceeds expanded metadata budget ({} KiB)",
                MAX_BAZIS_EXPANDED_BYTES >> 10
            )));
        }
        rows.push(CutlistRow {
            name,
            dim_a: a,
            dim_b: b,
            qty,
            thickness_mm: thick,
            decor,
            edge_banding: edge,
            note,
        });
    }
    if rows.is_empty() {
        return Err(FormatError::from(
            "cutlist CSV contains no valid panels".to_owned(),
        ));
    }
    Ok(rows)
}

pub fn inspect_furniture_csv(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let rows = parse_furniture_csv_bytes(&data)?;
    let mut panels = Vec::new();
    let mut blocks = Vec::new();
    let mut seen_blocks = HashSet::new();
    let mut default_thick = 16.0_f64;

    for r in rows {
        if (default_thick - 16.0).abs() == 0.0 && r.thickness_mm > 0.0 {
            default_thick = r.thickness_mm;
        }
        let mat = if r.decor.is_empty() {
            format!("ЛДСП {:.0} мм", r.thickness_mm)
        } else {
            r.decor.clone()
        };
        if seen_blocks.insert(mat.clone()) {
            blocks.push(mat.clone());
        }
        let col = guess_decor_color(&mat).hex;
        let sides = infer_edge_sides(&r.edge_banding);
        let len_mm = r.dim_a.max(r.dim_b);
        let wid_mm = r.dim_a.min(r.dim_b);
        if panels.len().saturating_add(r.qty) > MAX_BAZIS_PANELS {
            return Err(FormatError::from(format!(
                "cutlist CSV exceeds maximum expanded panel limit ({MAX_BAZIS_PANELS})"
            )));
        }
        for _ in 0..r.qty {
            let id = format!("panel-{}", panels.len() + 1);
            panels.push(FurniturePanelSummary {
                id,
                name: r.name.clone(),
                block: mat.clone(),
                orientation: "horizontal".to_owned(),
                min_mm: [0.0; 3],
                max_mm: [0.0; 3],
                length_mm: round2(len_mm),
                width_mm: round2(wid_mm),
                thickness_mm: round2(r.thickness_mm),
                material: mat.clone(),
                color: col.to_owned(),
                grain: infer_grain(&mat),
                edge_banding: r.edge_banding.clone(),
                edge_sides: sides,
                edge_length_m: compute_edge_length_m(len_mm, wid_mm, sides),
                area_m2: round3((len_mm * wid_mm) / 1_000_000.0),
                note: r.note.clone(),
            });
        }
    }
    layout_flat_panels(&mut panels);
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let proj = base
        .rfind('.')
        .map_or(base, |idx| if idx == 0 { base } else { &base[..idx] });
    let empty_hw = HashMap::new();
    finalize_furniture_summary(
        s,
        "cutlist-csv",
        proj,
        default_thick,
        "",
        blocks,
        &empty_hw,
        panels,
    )
}

struct XmlPanelDraft {
    name: String,
    block: String,
    mat: String,
    edge: String,
    note: String,
    l: f64,
    w: f64,
    t: f64,
    qty: usize,
}

fn parse_xml_f64(raw: &str) -> f64 {
    match raw.trim().replace(',', ".").parse::<f64>() {
        Ok(v) if is_finite(v) => v,
        _ => 0.0,
    }
}

fn is_panel_tag(low: &str) -> bool {
    matches!(low, "панель" | "деталь" | "panel" | "part" | "board")
}

struct XmlParserState {
    panels: Vec<FurniturePanelSummary>,
    expanded_bytes: usize,
    hardware: HashMap<String, usize>,
    block_order: Vec<String>,
    blocks_seen: HashSet<String>,
    project_name: String,
    stack: Vec<String>,
    cur: Option<XmlPanelDraft>,
    cur_block: String,
    char_buf: String,
    node_count: usize,
}

impl XmlParserState {
    fn new() -> Self {
        Self {
            panels: Vec::new(),
            expanded_bytes: 0,
            hardware: HashMap::new(),
            block_order: Vec::new(),
            blocks_seen: HashSet::new(),
            project_name: String::new(),
            stack: Vec::new(),
            cur: None,
            cur_block: String::new(),
            char_buf: String::new(),
            node_count: 0,
        }
    }

    #[allow(clippy::too_many_lines, clippy::cast_possible_truncation)]
    fn handle_start(&mut self, e: &BytesStart<'_>) -> FormatResult<String> {
        self.node_count += 1;
        if self.node_count > MAX_BAZIS_XML_NODES {
            return Err(FormatError::from(format!(
                "Bazis XML exceeds node budget ({MAX_BAZIS_XML_NODES})"
            )));
        }
        let local = e.local_name().as_ref().to_owned();
        let low = local.to_lowercase();
        self.stack.push(low.clone());
        if self.stack.len() > MAX_BAZIS_DEPTH {
            return Err(FormatError::from(format!(
                "Bazis XML exceeds nesting depth budget ({MAX_BAZIS_DEPTH})"
            )));
        }
        self.char_buf.clear();
        let mut attrs: HashMap<String, String> = HashMap::new();
        for attr_res in e.attributes() {
            let a = attr_res.map_err(|err| FormatError::from(format!("invalid XML: {err}")))?;
            let k = a.key.local_name().as_ref().to_lowercase();
            let v = a
                .normalized_value(XmlVersion::Explicit1_0)
                .map_err(|err| FormatError::from(format!("invalid XML: {err}")))?
                .trim()
                .to_owned();
            attrs.insert(k, v);
        }
        if matches!(low.as_str(), "проект" | "изделие" | "project" | "model")
            && self.project_name.is_empty()
        {
            for k in ["наименование", "имя", "name", "title"] {
                if let Some(v) = attrs.get(k)
                    && !v.is_empty()
                {
                    self.project_name.clone_from(v);
                    break;
                }
            }
        }
        if matches!(low.as_str(), "блок" | "сборка" | "block" | "group") {
            for k in ["наименование", "имя", "name"] {
                if let Some(v) = attrs.get(k)
                    && !v.is_empty()
                {
                    self.cur_block.clone_from(v);
                    if self.blocks_seen.insert(v.clone()) {
                        self.block_order.push(v.clone());
                    }
                    break;
                }
            }
        }
        if is_panel_tag(&low) {
            let mut draft = XmlPanelDraft {
                name: String::new(),
                block: self.cur_block.clone(),
                mat: String::new(),
                edge: String::new(),
                note: String::new(),
                l: 0.0,
                w: 0.0,
                t: 16.0,
                qty: 1,
            };
            for (k, v) in &attrs {
                match k.as_str() {
                    "наименование" | "имя" | "name" | "позиция" => {
                        if draft.name.is_empty() {
                            draft.name.clone_from(v);
                        }
                    }
                    "материал" | "декор" | "material" | "decor" => {
                        draft.mat.clone_from(v);
                    }
                    "кромка" | "кромление" | "облицовка" | "edge" | "edgebanding" =>
                    {
                        draft.edge.clone_from(v);
                    }
                    "длина" | "length" | "l" | "a" | "а" => draft.l = parse_xml_f64(v),
                    "ширина" | "width" | "w" | "b" | "б" => draft.w = parse_xml_f64(v),
                    "толщина" | "thickness" | "t" => {
                        let tv = parse_xml_f64(v);
                        if tv > 0.0 {
                            draft.t = tv;
                        }
                    }
                    "количество" | "qty" | "count" if !v.trim().is_empty() => {
                        let q = parse_xml_f64(v).round() as i64;
                        if q <= 0
                            || usize::try_from(q)
                                .ok()
                                .is_none_or(|x| x > MAX_BAZIS_PANEL_QTY)
                        {
                            return Err(FormatError::from(format!(
                                "Bazis XML panel quantity {q} exceeds allowed range 1..{MAX_BAZIS_PANEL_QTY}"
                            )));
                        }
                        draft.qty = usize::try_from(q).unwrap_or(1);
                    }
                    _ => {}
                }
            }
            self.cur = Some(draft);
        }
        if let Some(cur) = self.cur.as_mut()
            && matches!(low.as_str(), "кромка" | "облицовка" | "edge" | "butt")
        {
            for k in ["материал", "наименование", "name", "spec"] {
                if let Some(v) = attrs.get(k)
                    && !v.is_empty()
                {
                    if cur.edge.is_empty() {
                        cur.edge.clone_from(v);
                    } else {
                        cur.edge.push_str(", ");
                        cur.edge.push_str(v);
                    }
                    break;
                }
            }
        }
        if matches!(
            low.as_str(),
            "фурнитура" | "крепеж" | "крепёж" | "hardware" | "fastener"
        ) {
            let hw_name = attrs
                .get("наименование")
                .filter(|s| !s.is_empty())
                .or_else(|| attrs.get("name").filter(|s| !s.is_empty()));
            if let Some(hw) = hw_name {
                let q = attrs
                    .get("количество")
                    .map_or(0, |s| parse_xml_f64(s).round() as i64);
                let add = usize::try_from(q).ok().filter(|&v| v > 0).unwrap_or(1);
                *self.hardware.entry(hw.clone()).or_insert(0) += add;
            }
        }
        Ok(low)
    }

    #[allow(clippy::cast_possible_truncation)]
    fn handle_end(&mut self, low: &str) -> FormatResult<()> {
        let txt = self.char_buf.trim().to_owned();
        if let Some(cur) = self.cur.as_mut()
            && !txt.is_empty()
        {
            match low {
                "наименование" | "имя" | "name" => {
                    if cur.name.is_empty() {
                        cur.name = txt;
                    }
                }
                "материал" | "декор" | "material" | "decor" => {
                    if cur.mat.is_empty() {
                        cur.mat = txt;
                    }
                }
                "кромка" | "кромление" | "облицовка" | "edge" | "edgebanding" => {
                    if cur.edge.is_empty() {
                        cur.edge = txt;
                    }
                }
                "примечание" | "note" => cur.note = txt,
                "длина" | "length" | "a" | "а" => {
                    if cur.l == 0.0 {
                        cur.l = parse_xml_f64(&txt);
                    }
                }
                "ширина" | "width" | "b" | "б" => {
                    if cur.w == 0.0 {
                        cur.w = parse_xml_f64(&txt);
                    }
                }
                "толщина" | "thickness" => {
                    let tv = parse_xml_f64(&txt);
                    if tv > 0.0 {
                        cur.t = tv;
                    }
                }
                "количество" | "qty" | "count" => {
                    let q = parse_xml_f64(&txt).round() as i64;
                    if q <= 0
                        || usize::try_from(q)
                            .ok()
                            .is_none_or(|x| x > MAX_BAZIS_PANEL_QTY)
                    {
                        return Err(FormatError::from(format!(
                            "Bazis XML panel quantity {q} exceeds allowed range 1..{MAX_BAZIS_PANEL_QTY}"
                        )));
                    }
                    cur.qty = usize::try_from(q).unwrap_or(1);
                }
                _ => {}
            }
        }
        if is_panel_tag(low)
            && let Some(cur) = self.cur.take()
            && cur.l > 0.0
            && cur.w > 0.0
        {
            if self.panels.len().saturating_add(cur.qty) > MAX_BAZIS_PANELS {
                return Err(FormatError::from(format!(
                    "Bazis XML exceeds maximum expanded panel limit ({MAX_BAZIS_PANELS})"
                )));
            }
            let first_name = if cur.name.is_empty() {
                format!("panel-{}", self.panels.len() + 1)
            } else {
                cur.name.clone()
            };
            let panel_mat = if cur.mat.is_empty() {
                format!("ЛДСП {:.0} мм", cur.t)
            } else {
                cur.mat.clone()
            };
            validate_bazis_panel_strings(
                &first_name,
                &cur.block,
                &panel_mat,
                &cur.edge,
                &cur.note,
            )?;
            self.expanded_bytes = self.expanded_bytes.saturating_add(cur.qty.saturating_mul(
                first_name.len()
                    + cur.block.len()
                    + panel_mat.len()
                    + cur.edge.len()
                    + cur.note.len(),
            ));
            if self.expanded_bytes > MAX_BAZIS_EXPANDED_BYTES {
                return Err(FormatError::from(format!(
                    "Bazis XML exceeds expanded metadata budget ({} KiB)",
                    MAX_BAZIS_EXPANDED_BYTES >> 10
                )));
            }
            let col = guess_decor_color(&panel_mat).hex;
            let sides = infer_edge_sides(&cur.edge);
            let len_mm = cur.l.max(cur.w);
            let wid_mm = cur.l.min(cur.w);
            let grain = infer_grain(&panel_mat);
            let edge_len = compute_edge_length_m(len_mm, wid_mm, sides);
            let area = round3((cur.l * cur.w) / 1_000_000.0);
            for _ in 0..cur.qty {
                let id = format!("panel-{}", self.panels.len() + 1);
                let name = if cur.name.is_empty() {
                    id.clone()
                } else {
                    cur.name.clone()
                };
                self.panels.push(FurniturePanelSummary {
                    id,
                    name,
                    block: cur.block.clone(),
                    orientation: "horizontal".to_owned(),
                    min_mm: [0.0; 3],
                    max_mm: [0.0; 3],
                    length_mm: round2(len_mm),
                    width_mm: round2(wid_mm),
                    thickness_mm: round2(cur.t),
                    material: panel_mat.clone(),
                    color: col.to_owned(),
                    grain: grain.clone(),
                    edge_banding: cur.edge.clone(),
                    edge_sides: sides,
                    edge_length_m: edge_len,
                    area_m2: area,
                    note: cur.note.clone(),
                });
            }
        }
        if matches!(low, "блок" | "сборка" | "block" | "group") {
            self.cur_block.clear();
        }
        let _ = self.stack.pop();
        self.char_buf.clear();
        Ok(())
    }
}

pub fn inspect_bazis_xml(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if data.len() > MAX_BAZIS_SOURCE_BYTES {
        return Err(FormatError::from(format!(
            "Bazis XML exceeds {} MiB size limit",
            MAX_BAZIS_SOURCE_BYTES >> 20
        )));
    }
    let text = String::from_utf8_lossy(&data);
    let mut reader = Reader::from_str(&text);
    let mut state = XmlParserState::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let _ = state.handle_start(&e)?;
            }
            Ok(Event::Empty(e)) => {
                let low = state.handle_start(&e)?;
                state.handle_end(&low)?;
            }
            Ok(Event::Text(e)) => {
                let chunk = e.xml_content(XmlVersion::Explicit1_0);
                if state.char_buf.len().saturating_add(chunk.len()) > MAX_BAZIS_SINGLE_STRING {
                    return Err(FormatError::from(format!(
                        "Bazis XML text node exceeds {} KiB limit",
                        MAX_BAZIS_SINGLE_STRING >> 10
                    )));
                }
                state.char_buf.push_str(&chunk);
            }
            Ok(Event::GeneralRef(e)) => {
                let resolved = if let Ok(Some(ch)) = e.resolve_char_ref() {
                    ch.to_string()
                } else if let Some(ent) = quick_xml::escape::resolve_xml_entity(e.as_ref()) {
                    ent.to_owned()
                } else {
                    String::new()
                };
                if state.char_buf.len().saturating_add(resolved.len()) > MAX_BAZIS_SINGLE_STRING {
                    return Err(FormatError::from(format!(
                        "Bazis XML text node exceeds {} KiB limit",
                        MAX_BAZIS_SINGLE_STRING >> 10
                    )));
                }
                state.char_buf.push_str(&resolved);
            }
            Ok(Event::CData(e)) => {
                let chunk = e.xml_content(XmlVersion::Explicit1_0);
                if state.char_buf.len().saturating_add(chunk.len()) > MAX_BAZIS_SINGLE_STRING {
                    return Err(FormatError::from(format!(
                        "Bazis XML text node exceeds {} KiB limit",
                        MAX_BAZIS_SINGLE_STRING >> 10
                    )));
                }
                state.char_buf.push_str(&chunk);
            }
            Ok(Event::End(e)) => {
                let low = e.local_name().as_ref().to_lowercase();
                state.handle_end(&low)?;
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(FormatError::from(format!("invalid XML: {err}"))),
        }
    }
    if state.panels.is_empty() {
        return Err(FormatError::from(
            "XML file does not contain Bazis-Mebelshchik or furniture panel specifications"
                .to_owned(),
        ));
    }
    layout_flat_panels(&mut state.panels);
    finalize_furniture_summary(
        s,
        "bazis-xml",
        &state.project_name,
        16.0,
        "",
        state.block_order,
        &state.hardware,
        state.panels,
    )
}
