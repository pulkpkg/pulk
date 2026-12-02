//! Embedded SVGO-optimized SVG symbol sprite sheet with `~/.pulk/symbols.svg` customizer support.

use crate::dict::CmdConfig;
use std::collections::BTreeMap;
use std::f32::consts::{FRAC_PI_2, PI};
use std::fs;
use std::sync::OnceLock;

const DEFAULT_SYMBOLS_SVG: &str = include_str!("../assets/symbols.svg");

pub const OP_BEGIN_SHAPE: u32 = 0;
pub const OP_MOVE_TO: u32 = 1;
pub const OP_LINE_TO: u32 = 2;
pub const OP_CUBIC_TO: u32 = 3;
pub const OP_CLOSE: u32 = 4;
pub const OP_END_SHAPE: u32 = 5;

const FLAG_FILL: u32 = 1 << 0;
const FLAG_STROKE: u32 = 1 << 1;
const FLAG_EVEN_ODD: u32 = 1 << 2;
const KAPPA: f32 = 0.552_284_8;

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PulkSvgOp {
    pub tag: u32,
    pub flags: u32,
    pub args: [f32; 6],
}

impl PulkSvgOp {
    const fn op(tag: u32, flags: u32, args: [f32; 6]) -> Self {
        Self { tag, flags, args }
    }
}

#[derive(Debug, Clone)]
pub struct CompiledSymbol {
    pub viewbox: [f32; 4],
    pub ops: Vec<PulkSvgOp>,
}

#[derive(Debug, Clone, Copy)]
struct PaintStyle {
    has_fill: bool,
    has_stroke: bool,
    even_odd: bool,
    linecap: u32,
    linejoin: u32,
    stroke_width: f32,
}

impl Default for PaintStyle {
    fn default() -> Self {
        Self {
            has_fill: false,
            has_stroke: true,
            even_odd: false,
            linecap: 0,
            linejoin: 0,
            stroke_width: 0.72,
        }
    }
}

impl PaintStyle {
    fn apply_attrs(&mut self, attrs: &str) {
        for (key, v) in AttrIter::new(attrs) {
            match key {
                "fill" => self.has_fill = !v.eq_ignore_ascii_case("none"),
                "stroke" => self.has_stroke = !v.eq_ignore_ascii_case("none"),
                "fill-rule" => self.even_odd = v.eq_ignore_ascii_case("evenodd"),
                "stroke-width" => {
                    if let Ok(w) = v.trim().parse::<f32>()
                        && w > 0.0
                    {
                        self.stroke_width = w;
                    }
                }
                "stroke-linecap" => {
                    self.linecap = match v.trim() {
                        "butt" => 1,
                        "square" => 2,
                        _ => 0,
                    };
                }
                "stroke-linejoin" => {
                    self.linejoin = match v.trim() {
                        "miter" => 1,
                        "bevel" => 2,
                        _ => 0,
                    };
                }
                _ => {}
            }
        }
    }

    fn flags(&self) -> u32 {
        let mut f = 0u32;
        if self.has_fill {
            f |= FLAG_FILL;
        }
        if self.has_stroke {
            f |= FLAG_STROKE;
        }
        if self.even_odd {
            f |= FLAG_EVEN_ODD;
        }
        f | ((self.linecap & 3) << 3) | ((self.linejoin & 3) << 5)
    }
}

type SymbolTable = Box<[(Box<str>, CompiledSymbol)]>;

static SYMBOL_MAP: OnceLock<SymbolTable> = OnceLock::new();

fn load_symbol_map() -> SymbolTable {
    let mut map = BTreeMap::new();
    parse_sprite_sheet(DEFAULT_SYMBOLS_SVG, &mut map);
    if let Some(dir) = CmdConfig::config_dir() {
        let user_path = dir.join("symbols.svg");
        if let Ok(raw) = fs::read_to_string(user_path) {
            parse_sprite_sheet(&raw, &mut map);
        }
    }
    map.into_iter()
        .map(|(k, mut v)| {
            v.ops.shrink_to_fit();
            (k.into_boxed_str(), v)
        })
        .collect::<Vec<_>>()
        .into_boxed_slice()
}

pub fn lookup(id: &str) -> Option<&'static CompiledSymbol> {
    let slice = SYMBOL_MAP.get_or_init(load_symbol_map);
    slice
        .binary_search_by(|(k, _)| (**k).cmp(id))
        .ok()
        .map(|idx| &slice[idx].1)
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_symbol_lookup(
    id_ptr: *const u8,
    id_len: usize,
    out_viewbox: *mut [f32; 4],
    out_ops_ptr: *mut *const PulkSvgOp,
) -> usize {
    let Some(id) = (unsafe { crate::dict::ffi_str(id_ptr, id_len) }) else {
        return 0;
    };
    let Some(sym) = lookup(id) else {
        return 0;
    };
    if !out_viewbox.is_null() {
        unsafe { *out_viewbox = sym.viewbox };
    }
    if !out_ops_ptr.is_null() {
        unsafe { *out_ops_ptr = sym.ops.as_ptr() };
    }
    sym.ops.len()
}

pub fn parse_sprite_sheet(svg: &str, out: &mut BTreeMap<String, CompiledSymbol>) {
    let mut root_style = PaintStyle::default();
    if let Some(svg_start) = svg.find("<svg")
        && let Some(gt) = svg[svg_start..].find('>')
    {
        root_style.apply_attrs(&svg[svg_start + 4..svg_start + gt]);
    }

    let mut rest = svg;
    while let Some(sym_rel) = rest.find("<symbol") {
        let after_tag = &rest[sym_rel + 7..];
        let Some(gt) = after_tag.find('>') else {
            break;
        };
        let attrs = &after_tag[..gt];
        let body_start = &after_tag[gt + 1..];
        let Some(end_rel) = body_start.find("</symbol>") else {
            break;
        };
        let body = &body_start[..end_rel];
        if let Some(id) = attr_value(attrs, "id").map(str::trim).filter(|s| !s.is_empty()) {
            let mut sym_style = root_style;
            sym_style.apply_attrs(attrs);
            let viewbox = attr_value(attrs, "viewBox")
                .and_then(parse_viewbox)
                .unwrap_or([0.0, 0.0, 16.0, 16.0]);
            let mut ops = Vec::new();
            compile_symbol_body(body, sym_style, &mut ops);
            if !ops.is_empty() {
                out.insert(id.to_owned(), CompiledSymbol { viewbox, ops });
            }
        }
        rest = &body_start[end_rel + 9..];
    }
}

struct AttrIter<'a> {
    attrs: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> AttrIter<'a> {
    fn new(attrs: &'a str) -> Self {
        Self {
            attrs,
            bytes: attrs.as_bytes(),
            pos: 0,
        }
    }
}

impl<'a> Iterator for AttrIter<'a> {
    type Item = (&'a str, &'a str);

    fn next(&mut self) -> Option<Self::Item> {
        let bytes = self.bytes;
        while self.pos < bytes.len() {
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_whitespace() {
                self.pos += 1;
            }
            let key_start = self.pos;
            while self.pos < bytes.len() && !bytes[self.pos].is_ascii_whitespace() && bytes[self.pos] != b'=' {
                self.pos += 1;
            }
            if self.pos == key_start {
                if self.pos < bytes.len() {
                    self.pos += 1;
                }
                continue;
            }
            let key = &self.attrs[key_start..self.pos];
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_whitespace() {
                self.pos += 1;
            }
            if self.pos >= bytes.len() || bytes[self.pos] != b'=' {
                continue;
            }
            self.pos += 1;
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_whitespace() {
                self.pos += 1;
            }
            if self.pos >= bytes.len() {
                return None;
            }
            let quote = bytes[self.pos];
            if quote != b'"' && quote != b'\'' {
                continue;
            }
            self.pos += 1;
            let val_start = self.pos;
            while self.pos < bytes.len() && bytes[self.pos] != quote {
                self.pos += 1;
            }
            let val = &self.attrs[val_start..self.pos];
            if self.pos < bytes.len() {
                self.pos += 1;
            }
            return Some((key, val));
        }
        None
    }
}

fn attr_value<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    AttrIter::new(attrs).find_map(|(k, v)| (k == name).then_some(v))
}

fn parse_viewbox(raw: &str) -> Option<[f32; 4]> {
    let mut p = PathParser::new(raw);
    let x = p.next_num()?;
    let y = p.next_num()?;
    let w = p.next_num()?;
    let h = p.next_num()?;
    (w > 0.0 && h > 0.0).then_some([x, y, w, h])
}

fn compile_symbol_body(body: &str, base_style: PaintStyle, ops: &mut Vec<PulkSvgOp>) {
    let mut rest = body;
    let mut open_shape: Option<(u32, u32, usize)> = None;
    while let Some(lt) = rest.find('<') {
        let after_lt = &rest[lt + 1..];
        let Some(gt) = after_lt.find('>') else {
            break;
        };
        let tag_str = after_lt[..gt].trim();
        let tag_clean = tag_str.strip_suffix('/').unwrap_or(tag_str).trim();
        let mut split_idx = 0;
        while split_idx < tag_clean.len() && !tag_clean.as_bytes()[split_idx].is_ascii_whitespace() {
            split_idx += 1;
        }
        let name = &tag_clean[..split_idx];
        let attrs = &tag_clean[split_idx..];

        let mut style = base_style;
        style.apply_attrs(attrs);
        if style.has_fill || style.has_stroke {
            let flags = style.flags();
            let sw_bits = style.stroke_width.to_bits();
            let can_coalesce = !style.even_odd
                && matches!(open_shape, Some((f, sw, _)) if f == flags && sw == sw_bits);
            if !can_coalesce {
                if let Some((_, _, start_len)) = open_shape.take() {
                    if ops.len() > start_len + 1 {
                        ops.push(PulkSvgOp::op(OP_END_SHAPE, 0, [0.0; 6]));
                    } else {
                        ops.truncate(start_len);
                    }
                }
                let start_len = ops.len();
                ops.push(PulkSvgOp::op(
                    OP_BEGIN_SHAPE,
                    flags,
                    [style.stroke_width, 0.0, 0.0, 0.0, 0.0, 0.0],
                ));
                open_shape = Some((flags, sw_bits, start_len));
            }
            match name {
                "path" => {
                    for (k, v) in AttrIter::new(attrs) {
                        if k == "d" {
                            compile_path_d(v, ops);
                            break;
                        }
                    }
                }
                "circle" => {
                    let (mut cx, mut cy, mut r) = (0.0f32, 0.0f32, 0.0f32);
                    for (k, v) in AttrIter::new(attrs) {
                        match k {
                            "cx" => cx = v.trim().parse().unwrap_or(0.0),
                            "cy" => cy = v.trim().parse().unwrap_or(0.0),
                            "r" => r = v.trim().parse().unwrap_or(0.0),
                            _ => {}
                        }
                    }
                    if r > 0.0 {
                        push_ellipse(cx, cy, r, r, ops);
                    }
                }
                "ellipse" => {
                    let (mut cx, mut cy, mut rx, mut ry) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                    for (k, v) in AttrIter::new(attrs) {
                        match k {
                            "cx" => cx = v.trim().parse().unwrap_or(0.0),
                            "cy" => cy = v.trim().parse().unwrap_or(0.0),
                            "rx" => rx = v.trim().parse().unwrap_or(0.0),
                            "ry" => ry = v.trim().parse().unwrap_or(0.0),
                            _ => {}
                        }
                    }
                    if rx > 0.0 && ry > 0.0 {
                        push_ellipse(cx, cy, rx, ry, ops);
                    }
                }
                "rect" => {
                    let (mut x, mut y, mut w, mut h) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                    let (mut rx_opt, mut ry_opt) = (None, None);
                    for (k, v) in AttrIter::new(attrs) {
                        match k {
                            "x" => x = v.trim().parse().unwrap_or(0.0),
                            "y" => y = v.trim().parse().unwrap_or(0.0),
                            "width" => w = v.trim().parse().unwrap_or(0.0),
                            "height" => h = v.trim().parse().unwrap_or(0.0),
                            "rx" => rx_opt = v.trim().parse::<f32>().ok(),
                            "ry" => ry_opt = v.trim().parse::<f32>().ok(),
                            _ => {}
                        }
                    }
                    let rx = rx_opt.or(ry_opt).unwrap_or(0.0).min(w * 0.5).max(0.0);
                    let ry = ry_opt.or(Some(rx)).unwrap_or(0.0).min(h * 0.5).max(0.0);
                    if w > 0.0 && h > 0.0 {
                        push_rect(x, y, w, h, rx, ry, ops);
                    }
                }
                "line" => {
                    let (mut x1, mut y1, mut x2, mut y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                    for (k, v) in AttrIter::new(attrs) {
                        match k {
                            "x1" => x1 = v.trim().parse().unwrap_or(0.0),
                            "y1" => y1 = v.trim().parse().unwrap_or(0.0),
                            "x2" => x2 = v.trim().parse().unwrap_or(0.0),
                            "y2" => y2 = v.trim().parse().unwrap_or(0.0),
                            _ => {}
                        }
                    }
                    ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [x1, y1, 0.0, 0.0, 0.0, 0.0]));
                    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x2, y2, 0.0, 0.0, 0.0, 0.0]));
                }
                "polyline" | "polygon" => {
                    if let Some(pts) = attr_value(attrs, "points") {
                        let mut p = PathParser::new(pts);
                        if let (Some(x0), Some(y0)) = (p.next_num(), p.next_num()) {
                            ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [x0, y0, 0.0, 0.0, 0.0, 0.0]));
                            while let (Some(x), Some(y)) = (p.next_num(), p.next_num()) {
                                ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, y, 0.0, 0.0, 0.0, 0.0]));
                            }
                            if name == "polygon" {
                                ops.push(PulkSvgOp::op(OP_CLOSE, 0, [0.0; 6]));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        rest = &after_lt[gt + 1..];
    }
    if let Some((_, _, start_len)) = open_shape {
        if ops.len() > start_len + 1 {
            ops.push(PulkSvgOp::op(OP_END_SHAPE, 0, [0.0; 6]));
        } else {
            ops.truncate(start_len);
        }
    }
}

fn push_ellipse(cx: f32, cy: f32, rx: f32, ry: f32, ops: &mut Vec<PulkSvgOp>) {
    let ox = rx * KAPPA;
    let oy = ry * KAPPA;
    ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [cx + rx, cy, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry],
    ));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy],
    ));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry],
    ));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy],
    ));
    ops.push(PulkSvgOp::op(OP_CLOSE, 0, [0.0; 6]));
}

fn push_rect(x: f32, y: f32, w: f32, h: f32, rx: f32, ry: f32, ops: &mut Vec<PulkSvgOp>) {
    if rx <= 0.0 || ry <= 0.0 {
        ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [x, y, 0.0, 0.0, 0.0, 0.0]));
        ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x + w, y, 0.0, 0.0, 0.0, 0.0]));
        ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x + w, y + h, 0.0, 0.0, 0.0, 0.0]));
        ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, y + h, 0.0, 0.0, 0.0, 0.0]));
        ops.push(PulkSvgOp::op(OP_CLOSE, 0, [0.0; 6]));
        return;
    }
    let ox = rx * KAPPA;
    let oy = ry * KAPPA;
    ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [x + rx, y, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x + w - rx, y, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [x + w - rx + ox, y, x + w, y + ry - oy, x + w, y + ry],
    ));
    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x + w, y + h - ry, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [x + w, y + h - ry + oy, x + w - rx + ox, y + h, x + w - rx, y + h],
    ));
    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x + rx, y + h, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [x + rx - ox, y + h, x, y + h - ry + oy, x, y + h - ry],
    ));
    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, y + ry, 0.0, 0.0, 0.0, 0.0]));
    ops.push(PulkSvgOp::op(
        OP_CUBIC_TO,
        0,
        [x, y + ry - oy, x + rx - ox, y, x + rx, y],
    ));
    ops.push(PulkSvgOp::op(OP_CLOSE, 0, [0.0; 6]));
}

struct PathParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> PathParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            bytes: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_sep(&mut self) {
        while self.pos < self.bytes.len()
            && (self.bytes[self.pos].is_ascii_whitespace() || self.bytes[self.pos] == b',')
        {
            self.pos += 1;
        }
    }

    fn peek_is_num(&mut self) -> bool {
        self.skip_sep();
        self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b'0'..=b'9' | b'+' | b'-' | b'.')
    }

    fn next_cmd(&mut self) -> Option<u8> {
        self.skip_sep();
        if self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
            let c = self.bytes[self.pos];
            self.pos += 1;
            Some(c)
        } else {
            None
        }
    }

    fn next_flag(&mut self) -> Option<bool> {
        self.skip_sep();
        if self.pos < self.bytes.len() && (self.bytes[self.pos] == b'0' || self.bytes[self.pos] == b'1') {
            let v = self.bytes[self.pos] == b'1';
            self.pos += 1;
            Some(v)
        } else {
            None
        }
    }

    fn next_num(&mut self) -> Option<f32> {
        self.skip_sep();
        let start = self.pos;
        if self.pos >= self.bytes.len() {
            return None;
        }
        if matches!(self.bytes[self.pos], b'+' | b'-') {
            self.pos += 1;
        }
        let mut saw_digit = false;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            saw_digit = true;
            self.pos += 1;
        }
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'.' {
            self.pos += 1;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                saw_digit = true;
                self.pos += 1;
            }
        }
        if !saw_digit {
            self.pos = start;
            return None;
        }
        if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'e' | b'E') {
            let exp_start = self.pos;
            self.pos += 1;
            if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'+' | b'-') {
                self.pos += 1;
            }
            let mut exp_digits = false;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                exp_digits = true;
                self.pos += 1;
            }
            if !exp_digits {
                self.pos = exp_start;
            }
        }
        std::str::from_utf8(&self.bytes[start..self.pos])
            .ok()?
            .parse::<f32>()
            .ok()
    }
}

fn compile_path_d(d: &str, ops: &mut Vec<PulkSvgOp>) {
    let mut p = PathParser::new(d);
    let mut cx = 0.0f32;
    let mut cy = 0.0f32;
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut last_c2: Option<(f32, f32)> = None;
    let mut last_q: Option<(f32, f32)> = None;

    while let Some(cmd) = p.next_cmd() {
        let rel = cmd.is_ascii_lowercase();
        match cmd.to_ascii_uppercase() {
            b'M' => {
                let mut first = true;
                while p.peek_is_num() {
                    let (Some(mut x), Some(mut y)) = (p.next_num(), p.next_num()) else {
                        break;
                    };
                    if rel {
                        x += cx;
                        y += cy;
                    }
                    if first {
                        ops.push(PulkSvgOp::op(OP_MOVE_TO, 0, [x, y, 0.0, 0.0, 0.0, 0.0]));
                        sx = x;
                        sy = y;
                        first = false;
                    } else {
                        ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, y, 0.0, 0.0, 0.0, 0.0]));
                    }
                    cx = x;
                    cy = y;
                }
                last_c2 = None;
                last_q = None;
            }
            b'L' => {
                while p.peek_is_num() {
                    let (Some(mut x), Some(mut y)) = (p.next_num(), p.next_num()) else {
                        break;
                    };
                    if rel {
                        x += cx;
                        y += cy;
                    }
                    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, y, 0.0, 0.0, 0.0, 0.0]));
                    cx = x;
                    cy = y;
                }
                last_c2 = None;
                last_q = None;
            }
            b'H' => {
                while p.peek_is_num() {
                    let Some(mut x) = p.next_num() else { break };
                    if rel {
                        x += cx;
                    }
                    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x, cy, 0.0, 0.0, 0.0, 0.0]));
                    cx = x;
                }
                last_c2 = None;
                last_q = None;
            }
            b'V' => {
                while p.peek_is_num() {
                    let Some(mut y) = p.next_num() else { break };
                    if rel {
                        y += cy;
                    }
                    ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [cx, y, 0.0, 0.0, 0.0, 0.0]));
                    cy = y;
                }
                last_c2 = None;
                last_q = None;
            }
            b'C' => {
                while p.peek_is_num() {
                    let (Some(mut x1), Some(mut y1), Some(mut x2), Some(mut y2), Some(mut x), Some(mut y)) = (
                        p.next_num(),
                        p.next_num(),
                        p.next_num(),
                        p.next_num(),
                        p.next_num(),
                        p.next_num(),
                    ) else {
                        break;
                    };
                    if rel {
                        x1 += cx;
                        y1 += cy;
                        x2 += cx;
                        y2 += cy;
                        x += cx;
                        y += cy;
                    }
                    ops.push(PulkSvgOp::op(OP_CUBIC_TO, 0, [x1, y1, x2, y2, x, y]));
                    last_c2 = Some((x2, y2));
                    last_q = None;
                    cx = x;
                    cy = y;
                }
            }
            b'S' => {
                while p.peek_is_num() {
                    let (Some(mut x2), Some(mut y2), Some(mut x), Some(mut y)) =
                        (p.next_num(), p.next_num(), p.next_num(), p.next_num())
                    else {
                        break;
                    };
                    if rel {
                        x2 += cx;
                        y2 += cy;
                        x += cx;
                        y += cy;
                    }
                    let (x1, y1) = last_c2.map_or((cx, cy), |(px, py)| (2.0 * cx - px, 2.0 * cy - py));
                    ops.push(PulkSvgOp::op(OP_CUBIC_TO, 0, [x1, y1, x2, y2, x, y]));
                    last_c2 = Some((x2, y2));
                    last_q = None;
                    cx = x;
                    cy = y;
                }
            }
            b'Q' => {
                while p.peek_is_num() {
                    let (Some(mut qx), Some(mut qy), Some(mut x), Some(mut y)) =
                        (p.next_num(), p.next_num(), p.next_num(), p.next_num())
                    else {
                        break;
                    };
                    if rel {
                        qx += cx;
                        qy += cy;
                        x += cx;
                        y += cy;
                    }
                    let c1x = cx + (2.0 / 3.0) * (qx - cx);
                    let c1y = cy + (2.0 / 3.0) * (qy - cy);
                    let c2x = x + (2.0 / 3.0) * (qx - x);
                    let c2y = y + (2.0 / 3.0) * (qy - y);
                    ops.push(PulkSvgOp::op(OP_CUBIC_TO, 0, [c1x, c1y, c2x, c2y, x, y]));
                    last_q = Some((qx, qy));
                    last_c2 = None;
                    cx = x;
                    cy = y;
                }
            }
            b'T' => {
                while p.peek_is_num() {
                    let (Some(mut x), Some(mut y)) = (p.next_num(), p.next_num()) else {
                        break;
                    };
                    if rel {
                        x += cx;
                        y += cy;
                    }
                    let (qx, qy) = last_q.map_or((cx, cy), |(px, py)| (2.0 * cx - px, 2.0 * cy - py));
                    let c1x = cx + (2.0 / 3.0) * (qx - cx);
                    let c1y = cy + (2.0 / 3.0) * (qy - cy);
                    let c2x = x + (2.0 / 3.0) * (qx - x);
                    let c2y = y + (2.0 / 3.0) * (qy - y);
                    ops.push(PulkSvgOp::op(OP_CUBIC_TO, 0, [c1x, c1y, c2x, c2y, x, y]));
                    last_q = Some((qx, qy));
                    last_c2 = None;
                    cx = x;
                    cy = y;
                }
            }
            b'A' => {
                while p.peek_is_num() {
                    let (
                        Some(rx),
                        Some(ry),
                        Some(x_rot),
                        Some(large_arc),
                        Some(sweep),
                        Some(mut x),
                        Some(mut y),
                    ) = (
                        p.next_num(),
                        p.next_num(),
                        p.next_num(),
                        p.next_flag(),
                        p.next_flag(),
                        p.next_num(),
                        p.next_num(),
                    )
                    else {
                        break;
                    };
                    if rel {
                        x += cx;
                        y += cy;
                    }
                    arc_to_cubics(cx, cy, rx, ry, x_rot, large_arc, sweep, x, y, ops);
                    cx = x;
                    cy = y;
                }
                last_c2 = None;
                last_q = None;
            }
            b'Z' => {
                ops.push(PulkSvgOp::op(OP_CLOSE, 0, [0.0; 6]));
                cx = sx;
                cy = sy;
                last_c2 = None;
                last_q = None;
            }
            _ => {}
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn arc_to_cubics(
    x1: f32,
    y1: f32,
    rx_in: f32,
    ry_in: f32,
    phi_deg: f32,
    large_arc: bool,
    sweep: bool,
    x2: f32,
    y2: f32,
    ops: &mut Vec<PulkSvgOp>,
) {
    if (x1 - x2).abs() < 1e-6 && (y1 - y2).abs() < 1e-6 {
        return;
    }
    let mut rx = rx_in.abs();
    let mut ry = ry_in.abs();
    if rx < 1e-6 || ry < 1e-6 {
        ops.push(PulkSvgOp::op(OP_LINE_TO, 0, [x2, y2, 0.0, 0.0, 0.0, 0.0]));
        return;
    }
    let (sin_p, cos_p) = if phi_deg == 0.0 {
        (0.0, 1.0)
    } else {
        phi_deg.to_radians().sin_cos()
    };
    let dx2 = (x1 - x2) * 0.5;
    let dy2 = (y1 - y2) * 0.5;
    let x1p = cos_p * dx2 + sin_p * dy2;
    let y1p = -sin_p * dx2 + cos_p * dy2;

    let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if lambda > 1.0 {
        let s = lambda.sqrt();
        rx *= s;
        ry *= s;
    }

    let rx2 = rx * rx;
    let ry2 = ry * ry;
    let x1p2 = x1p * x1p;
    let y1p2 = y1p * y1p;
    let num = (rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2).max(0.0);
    let den = (rx2 * y1p2 + ry2 * x1p2).max(1e-12);
    let sign = if large_arc == sweep { -1.0 } else { 1.0 };
    let coef = sign * (num / den).sqrt();
    let cxp = coef * (rx * y1p / ry);
    let cyp = coef * (-ry * x1p / rx);

    let cx = cos_p * cxp - sin_p * cyp + (x1 + x2) * 0.5;
    let cy = sin_p * cxp + cos_p * cyp + (y1 + y2) * 0.5;

    let vx1 = (x1p - cxp) / rx;
    let vy1 = (y1p - cyp) / ry;
    let vx2 = (-x1p - cxp) / rx;
    let vy2 = (-y1p - cyp) / ry;

    let theta1 = vec_angle(1.0, 0.0, vx1, vy1);
    let mut dtheta = vec_angle(vx1, vy1, vx2, vy2);
    if !sweep && dtheta > 0.0 {
        dtheta -= 2.0 * PI;
    } else if sweep && dtheta < 0.0 {
        dtheta += 2.0 * PI;
    }

    let segs = (dtheta.abs() / FRAC_PI_2).ceil().max(1.0) as usize;
    let delta = dtheta / segs as f32;
    let alpha = (4.0 / 3.0) * (delta * 0.25).tan();

    for i in 0..segs {
        let t1 = theta1 + i as f32 * delta;
        let t2 = t1 + delta;
        let (s1, c1) = t1.sin_cos();
        let (s2, c2) = t2.sin_cos();
        let p1x = c1 - alpha * s1;
        let p1y = s1 + alpha * c1;
        let p2x = c2 + alpha * s2;
        let p2y = s2 - alpha * c2;

        let map_pt = |px: f32, py: f32| -> (f32, f32) {
            let ex = rx * px;
            let ey = ry * py;
            (cos_p * ex - sin_p * ey + cx, sin_p * ex + cos_p * ey + cy)
        };
        let (c1x, c1y) = map_pt(p1x, p1y);
        let (c2x, c2y) = map_pt(p2x, p2y);
        let (ex, ey) = if i + 1 == segs { (x2, y2) } else { map_pt(c2, s2) };
        ops.push(PulkSvgOp::op(OP_CUBIC_TO, 0, [c1x, c1y, c2x, c2y, ex, ey]));
    }
}

fn vec_angle(ux: f32, uy: f32, vx: f32, vy: f32) -> f32 {
    let dot = ux * vx + uy * vy;
    let len = ((ux * ux + uy * uy) * (vx * vx + vy * vy)).sqrt().max(1e-12);
    let ang = (dot / len).clamp(-1.0, 1.0).acos();
    if ux * vy - uy * vx < 0.0 { -ang } else { ang }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_33_SYMBOLS: &[&str] = &[
        "globe", "command", "option", "control", "shift", "caps-lock", "fn-key", "escape",
        "return", "tab", "delete", "forward-delete", "space",
        "arrow-up", "arrow-down", "arrow-left", "arrow-right", "page-up", "page-down", "home", "end",
        "pulk-nib", "battery-bolt", "battery-100", "battery-75", "battery-50", "battery-25", "battery-0",
        "insomnia", "snap-left", "snap-right", "snap-fill", "snap-undo",
    ];

    #[test]
    fn parses_all_33_default_symbols() {
        let mut map = BTreeMap::new();
        parse_sprite_sheet(DEFAULT_SYMBOLS_SVG, &mut map);
        assert_eq!(map.len(), 33);
        for &id in ALL_33_SYMBOLS {
            let sym = map.get(id).unwrap_or_else(|| panic!("missing symbol {id}"));
            assert!(sym.viewbox[2] > 0.0 && sym.viewbox[3] > 0.0);
            assert!(sym.ops.len() >= 3);
            assert_eq!(sym.ops[0].tag, OP_BEGIN_SHAPE);
            assert_eq!(sym.ops.last().unwrap().tag, OP_END_SHAPE);
        }
    }

    #[test]
    fn supports_svgo_compact_arcs_and_primitives() {
        let svg = r##"<svg viewBox="0 0 16 16" fill="none" stroke="#111" stroke-width="1.5">
            <symbol id="arc-test" viewBox="0 0 16 16">
                <path d="M2 8a6 6 0 1112 0 6 6 0 11-12 0z"/>
            </symbol>
            <symbol id="prim-test" viewBox="0 0 16 16">
                <circle cx="8" cy="8" r="4"/>
                <ellipse cx="8" cy="8" rx="6" ry="3"/>
                <rect x="2" y="2" width="12" height="12" rx="2"/>
                <line x1="1" y1="1" x2="15" y2="15"/>
                <polyline points="1 2 3 4"/>
                <polygon points="1,2 3,4 5,6"/>
            </symbol>
        </svg>"##;
        let mut map = BTreeMap::new();
        parse_sprite_sheet(svg, &mut map);
        assert!(map["arc-test"].ops.iter().any(|op| op.tag == OP_CUBIC_TO));
        assert_eq!(
            map["prim-test"].ops.iter().filter(|op| op.tag == OP_BEGIN_SHAPE).count(),
            1
        );
    }

    #[test]
    fn user_override_merges_over_defaults() {
        let mut map = BTreeMap::new();
        parse_sprite_sheet(DEFAULT_SYMBOLS_SVG, &mut map);
        let custom = r#"<svg><symbol id="command" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12"/></symbol><symbol id="custom-user-key" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></symbol></svg>"#;
        parse_sprite_sheet(custom, &mut map);
        assert_eq!(map.len(), 34);
        assert!(map.contains_key("custom-user-key"));
        assert!(map["command"].ops.iter().all(|op| op.tag != OP_CUBIC_TO));
    }

    #[test]
    fn ffi_lookup_handles_valid_unknown_and_null() {
        let mut vb = [0.0f32; 4];
        let mut ptr: *const PulkSvgOp = std::ptr::null();
        let n = pulk_cmd_symbol_lookup(b"globe".as_ptr(), 5, &raw mut vb, &raw mut ptr);
        assert!(n > 0 && !ptr.is_null() && vb[2] == 16.0);
        assert_eq!(pulk_cmd_symbol_lookup(b"nope".as_ptr(), 4, &raw mut vb, &raw mut ptr), 0);
        assert_eq!(pulk_cmd_symbol_lookup(std::ptr::null(), 0, &raw mut vb, &raw mut ptr), 0);
    }

    #[test]
    fn coalesces_same_style_shapes_and_parses_svgo_quadratics() {
        let globe = lookup("globe").expect("globe symbol");
        let begins = globe.ops.iter().filter(|op| op.tag == OP_BEGIN_SHAPE).count();
        let ends = globe.ops.iter().filter(|op| op.tag == OP_END_SHAPE).count();
        assert_eq!(begins, 1);
        assert_eq!(ends, 1);

        let svg = r##"<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width=".5">
            <symbol id="q-test" viewBox="0 0 16 16">
                <path d="M7.56 6.75q-.68 0-.68.7v1.93m-.56-1.66h1.24m.76 0v1.66m0-1.12q.32-.54.8-.55.55.02.56.63v1.04"/>
            </symbol>
        </svg>"##;
        let mut map = BTreeMap::new();
        parse_sprite_sheet(svg, &mut map);
        let sym = map.get("q-test").expect("q-test parsed");
        assert_eq!(sym.ops.iter().filter(|op| op.tag == OP_CUBIC_TO).count(), 3);
    }
}
