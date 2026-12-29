//! Bounded evaluator for Bazis-Mebelshchik JavaScript furniture generation scripts.

use crate::error::{FormatError, FormatResult};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;

use crate::companions::CompanionCollector;
use crate::sanitize::{is_finite, round2, round3, safe_inspect_io_error};
use crate::types::{FurniturePanelSummary, Summary};

use super::script_lexer::{Tok, TokKind, detect_bazis_script, lex_bazis_js};
use super::xml_csv::{CutlistRow, parse_furniture_csv_bytes};
use super::{
    ERR_NOT_CUTLIST_CSV, MAX_BAZIS_BUTTS_PER_PART, MAX_BAZIS_DEPTH, MAX_BAZIS_LOOP_ITERS,
    MAX_BAZIS_PANELS, MAX_BAZIS_SINGLE_STRING, MAX_BAZIS_STEPS, MAX_BAZIS_STRING_BYTES,
    compute_edge_length_m, finalize_furniture_summary, guess_decor_color, infer_edge_sides,
    infer_grain, validate_bazis_panel_strings,
};

#[derive(Debug, Clone)]
struct FuncDef {
    params: Vec<String>,
    body: Vec<Tok>,
    env_id: usize,
}

#[derive(Debug, Clone, Copy)]
enum BuiltinFn {
    PanelBuild,
    PanelAddButt(usize),
    PanelTranslate(usize),
    ActiveMatMake,
    SetActiveMaterial,
    MathAbs,
    MathMin,
    MathMax,
    MathRound,
    MathFloor,
    MathCeil,
    MathSqrt,
    Noop,
    BeginBlock,
    EndBlock,
    AddVertPanel,
    AddHorizPanel,
    AddFrontPanel,
    AddPanel,
    AddFastener,
    AddFurniture,
}

#[derive(Debug, Clone)]
enum Val {
    Undef,
    Number(f64),
    Str(String),
    Bool(bool),
    Obj(usize),
    Func(FuncDef),
    Builtin(BuiltinFn),
}

impl Val {
    fn truthy(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Number(v) => *v != 0.0 && !v.is_nan(),
            Self::Str(s) => !s.is_empty(),
            Self::Obj(_) | Self::Func(_) | Self::Builtin(_) => true,
            Self::Undef => false,
        }
    }

    fn as_num(&self) -> f64 {
        match self {
            Self::Number(v) => *v,
            Self::Bool(b) => {
                if *b {
                    1.0
                } else {
                    0.0
                }
            }
            Self::Str(s) => s.trim().parse::<f64>().unwrap_or(0.0),
            Self::Undef | Self::Obj(_) | Self::Func(_) | Self::Builtin(_) => 0.0,
        }
    }

    fn as_str(&self) -> String {
        match self {
            Self::Str(s) => s.clone(),
            Self::Number(v) => format_js_float(*v),
            Self::Bool(b) => {
                if *b {
                    "true".to_owned()
                } else {
                    "false".to_owned()
                }
            }
            Self::Undef | Self::Obj(_) | Self::Func(_) | Self::Builtin(_) => String::new(),
        }
    }

    const fn is_str(&self) -> bool {
        matches!(self, Self::Str(_))
    }
}

fn format_js_float(v: f64) -> String {
    if v.is_nan() {
        return "NaN".to_owned();
    }
    if v.is_infinite() {
        return if v.is_sign_negative() {
            "-Inf".to_owned()
        } else {
            "+Inf".to_owned()
        };
    }
    if v == 0.0 {
        return "0".to_owned();
    }
    format!("{v}")
}

struct Env {
    vars: HashMap<String, Val>,
    parent: Option<usize>,
}

struct PanelObj {
    id: String,
    orientation: &'static str,
    x1: f64,
    y1: f64,
    z1: f64,
    x2: f64,
    y2: f64,
    z2: f64,
    thickness: f64,
    block: String,
    material: String,
    butts: Vec<String>,
    obj_id: usize,
}

struct Runtime {
    envs: Vec<Env>,
    objs: Vec<HashMap<String, Val>>,
    panels: Vec<PanelObj>,
    block_stack: Vec<String>,
    blocks_seen: HashSet<String>,
    block_order: Vec<String>,
    hardware: HashMap<String, usize>,
    active_mat_obj: usize,
    active_mat_name: String,
    active_thickness: f64,
    project_name: String,
    steps: usize,
    max_steps: usize,
    depth: usize,
    max_depth: usize,
    string_bytes: usize,
    max_string_bytes: usize,
    max_panels: usize,
    err: Option<String>,
}

impl Runtime {
    fn new(default_thick: f64) -> Self {
        Self {
            envs: Vec::new(),
            objs: Vec::new(),
            panels: Vec::new(),
            block_stack: Vec::new(),
            blocks_seen: HashSet::new(),
            block_order: Vec::new(),
            hardware: HashMap::new(),
            active_mat_obj: 0,
            active_mat_name: format!("ЛДСП {default_thick:.0} мм"),
            active_thickness: default_thick,
            project_name: String::new(),
            steps: 0,
            max_steps: MAX_BAZIS_STEPS,
            depth: 0,
            max_depth: MAX_BAZIS_DEPTH,
            string_bytes: 0,
            max_string_bytes: MAX_BAZIS_STRING_BYTES,
            max_panels: MAX_BAZIS_PANELS,
            err: None,
        }
    }

    fn fail(&mut self, msg: String) {
        if self.err.is_none() {
            self.err = Some(msg);
        }
    }

    fn step(&mut self) -> bool {
        if self.err.is_some() {
            return false;
        }
        self.steps += 1;
        if self.steps > self.max_steps {
            self.fail(format!(
                "Bazis script exceeded execution step budget ({})",
                self.max_steps
            ));
            return false;
        }
        true
    }

    fn enter_depth(&mut self) -> bool {
        if self.err.is_some() {
            return false;
        }
        self.depth += 1;
        if self.depth > self.max_depth {
            self.fail(format!(
                "Bazis script exceeded nesting depth budget ({})",
                self.max_depth
            ));
            return false;
        }
        true
    }

    fn leave_depth(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    fn new_env(&mut self, parent: Option<usize>) -> usize {
        let id = self.envs.len();
        self.envs.push(Env {
            vars: HashMap::new(),
            parent,
        });
        id
    }

    fn new_obj(&mut self, map: HashMap<String, Val>) -> usize {
        let id = self.objs.len();
        self.objs.push(map);
        id
    }

    fn env_get(&self, env_id: usize, name: &str) -> Val {
        let mut cur = Some(env_id);
        while let Some(id) = cur {
            if let Some(env) = self.envs.get(id) {
                if let Some(v) = env.vars.get(name) {
                    return v.clone();
                }
                cur = env.parent;
            } else {
                break;
            }
        }
        Val::Undef
    }

    fn env_set(&mut self, env_id: usize, name: &str, val: Val) {
        let mut cur = Some(env_id);
        while let Some(id) = cur {
            if self
                .envs
                .get(id)
                .is_some_and(|env| env.vars.contains_key(name))
            {
                if let Some(env) = self.envs.get_mut(id) {
                    env.vars.insert(name.to_owned(), val);
                }
                return;
            }
            cur = self.envs.get(id).and_then(|env| env.parent);
        }
        if let Some(env) = self.envs.get_mut(env_id) {
            env.vars.insert(name.to_owned(), val);
        }
    }

    fn env_define(&mut self, env_id: usize, name: &str, val: Val) {
        if let Some(env) = self.envs.get_mut(env_id) {
            env.vars.insert(name.to_owned(), val);
        }
    }

    fn alloc_str(&mut self, s: String) -> Val {
        if self.err.is_some() {
            return Val::Undef;
        }
        if s.len() > MAX_BAZIS_SINGLE_STRING {
            self.fail(format!(
                "Bazis script string exceeds {} KiB limit",
                MAX_BAZIS_SINGLE_STRING >> 10
            ));
            return Val::Undef;
        }
        self.string_bytes = self.string_bytes.saturating_add(s.len());
        if self.string_bytes > self.max_string_bytes {
            self.fail(format!(
                "Bazis script exceeded string allocation budget ({} MiB)",
                self.max_string_bytes >> 20
            ));
            return Val::Undef;
        }
        Val::Str(s)
    }

    fn current_block(&self) -> String {
        self.block_stack.last().cloned().unwrap_or_default()
    }

    #[allow(clippy::too_many_arguments)]
    fn make_panel_obj(
        &mut self,
        orient: &'static str,
        mut x1: f64,
        mut y1: f64,
        mut z1: f64,
        mut x2: f64,
        mut y2: f64,
        mut z2: f64,
        thick: f64,
    ) -> Val {
        if self.err.is_some() {
            return Val::Undef;
        }
        if self.panels.len() >= self.max_panels {
            self.fail(format!(
                "Bazis script exceeded panel budget ({})",
                self.max_panels
            ));
            return Val::Undef;
        }
        if !is_finite(x1)
            || !is_finite(y1)
            || !is_finite(z1)
            || !is_finite(x2)
            || !is_finite(y2)
            || !is_finite(z2)
            || !is_finite(thick)
        {
            self.fail("Bazis script produced non-finite panel coordinates".to_owned());
            return Val::Undef;
        }
        if x1 > x2 {
            std::mem::swap(&mut x1, &mut x2);
        }
        if y1 > y2 {
            std::mem::swap(&mut y1, &mut y2);
        }
        if z1 > z2 {
            std::mem::swap(&mut z1, &mut z2);
        }
        let panel_idx = self.panels.len();
        let id = format!("panel-{}", panel_idx + 1);
        let mut props = HashMap::new();
        props.insert("Name".to_owned(), Val::Str(String::new()));
        props.insert(
            "MaterialName".to_owned(),
            Val::Str(self.active_mat_name.clone()),
        );
        props.insert("Thickness".to_owned(), Val::Number(thick));
        props.insert("Build".to_owned(), Val::Builtin(BuiltinFn::PanelBuild));
        props.insert(
            "AddButt".to_owned(),
            Val::Builtin(BuiltinFn::PanelAddButt(panel_idx)),
        );
        props.insert(
            "Translate".to_owned(),
            Val::Builtin(BuiltinFn::PanelTranslate(panel_idx)),
        );
        let obj_id = self.new_obj(props);
        let block = self.current_block();
        let material = self.active_mat_name.clone();
        self.panels.push(PanelObj {
            id,
            orientation: orient,
            x1,
            y1,
            z1,
            x2,
            y2,
            z2,
            thickness: thick,
            block,
            material,
            butts: Vec::new(),
            obj_id,
        });
        Val::Obj(obj_id)
    }

    #[allow(clippy::too_many_lines)]
    fn call_builtin(&mut self, b: BuiltinFn, args: &[Val], self_val: Option<&Val>) -> Val {
        match b {
            BuiltinFn::PanelBuild => self_val.cloned().unwrap_or(Val::Undef),
            BuiltinFn::PanelAddButt(panel_idx) => {
                if let Some(p) = self.panels.get_mut(panel_idx) {
                    if p.butts.len() >= MAX_BAZIS_BUTTS_PER_PART {
                        self.fail(format!(
                            "Bazis panel exceeded edge banding limit ({MAX_BAZIS_BUTTS_PER_PART})"
                        ));
                        return Val::Undef;
                    }
                    let label = args
                        .first()
                        .map(Val::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Edge".to_owned());
                    p.butts.push(label);
                }
                Val::Undef
            }
            BuiltinFn::PanelTranslate(panel_idx) => {
                if args.len() >= 3 {
                    let (dx, dy, dz) = (args[0].as_num(), args[1].as_num(), args[2].as_num());
                    if !is_finite(dx) || !is_finite(dy) || !is_finite(dz) {
                        self.fail("Bazis script produced non-finite panel coordinates".to_owned());
                        return Val::Undef;
                    }
                    if let Some(p) = self.panels.get_mut(panel_idx) {
                        p.x1 += dx;
                        p.x2 += dx;
                        p.y1 += dy;
                        p.y2 += dy;
                        p.z1 += dz;
                        p.z2 += dz;
                        if !is_finite(p.x1)
                            || !is_finite(p.x2)
                            || !is_finite(p.y1)
                            || !is_finite(p.y2)
                            || !is_finite(p.z1)
                            || !is_finite(p.z2)
                        {
                            self.fail(
                                "Bazis script produced non-finite panel coordinates".to_owned(),
                            );
                            return Val::Undef;
                        }
                    }
                }
                self_val.cloned().unwrap_or(Val::Undef)
            }
            BuiltinFn::ActiveMatMake => {
                if let Some(s) = args.first().map(Val::as_str).filter(|s| !s.is_empty()) {
                    self.active_mat_name.clone_from(&s);
                    if let Some(Val::Obj(id)) = self_val
                        && let Some(obj) = self.objs.get_mut(*id)
                    {
                        obj.insert("Name".to_owned(), Val::Str(s));
                    }
                }
                if let Some(t) = args
                    .get(1)
                    .map(Val::as_num)
                    .filter(|v| is_finite(*v) && *v > 0.0)
                {
                    self.active_thickness = t;
                    if let Some(Val::Obj(id)) = self_val
                        && let Some(obj) = self.objs.get_mut(*id)
                    {
                        obj.insert("Thickness".to_owned(), Val::Number(t));
                    }
                }
                self_val.cloned().unwrap_or(Val::Undef)
            }
            BuiltinFn::SetActiveMaterial => {
                if let Some(s) = args.first().map(Val::as_str).filter(|s| !s.is_empty()) {
                    self.active_mat_name.clone_from(&s);
                    if let Some(obj) = self.objs.get_mut(self.active_mat_obj) {
                        obj.insert("Name".to_owned(), Val::Str(s));
                    }
                }
                if let Some(t) = args
                    .get(1)
                    .map(Val::as_num)
                    .filter(|v| is_finite(*v) && *v > 0.0)
                {
                    self.active_thickness = t;
                    if let Some(obj) = self.objs.get_mut(self.active_mat_obj) {
                        obj.insert("Thickness".to_owned(), Val::Number(t));
                    }
                }
                Val::Undef
            }
            BuiltinFn::MathAbs => Val::Number(args.first().map_or(0.0, |v| v.as_num().abs())),
            BuiltinFn::MathMin => Val::Number(if args.len() >= 2 {
                args[0].as_num().min(args[1].as_num())
            } else {
                0.0
            }),
            BuiltinFn::MathMax => Val::Number(if args.len() >= 2 {
                args[0].as_num().max(args[1].as_num())
            } else {
                0.0
            }),
            BuiltinFn::MathRound => Val::Number(args.first().map_or(0.0, |v| v.as_num().round())),
            BuiltinFn::MathFloor => Val::Number(args.first().map_or(0.0, |v| v.as_num().floor())),
            BuiltinFn::MathCeil => Val::Number(args.first().map_or(0.0, |v| v.as_num().ceil())),
            BuiltinFn::MathSqrt => Val::Number(args.first().map_or(0.0, |v| v.as_num().sqrt())),
            BuiltinFn::Noop => Val::Undef,
            BuiltinFn::BeginBlock => {
                let name = args
                    .first()
                    .map(Val::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Block".to_owned());
                if self.block_stack.is_empty() && self.project_name.is_empty() {
                    self.project_name.clone_from(&name);
                }
                self.block_stack.push(name.clone());
                if self.blocks_seen.insert(name.clone()) {
                    self.block_order.push(name);
                }
                Val::Undef
            }
            BuiltinFn::EndBlock => {
                let _ = self.block_stack.pop();
                Val::Undef
            }
            BuiltinFn::AddVertPanel => {
                if args.len() < 5 {
                    return Val::Undef;
                }
                let t = self.active_thickness;
                self.make_panel_obj(
                    "vertical",
                    args[4].as_num(),
                    args[1].as_num(),
                    args[0].as_num(),
                    args[4].as_num() + t,
                    args[3].as_num(),
                    args[2].as_num(),
                    t,
                )
            }
            BuiltinFn::AddHorizPanel => {
                if args.len() < 5 {
                    return Val::Undef;
                }
                let t = self.active_thickness;
                self.make_panel_obj(
                    "horizontal",
                    args[0].as_num(),
                    args[4].as_num(),
                    args[1].as_num(),
                    args[2].as_num(),
                    args[4].as_num() + t,
                    args[3].as_num(),
                    t,
                )
            }
            BuiltinFn::AddFrontPanel => {
                if args.len() < 5 {
                    return Val::Undef;
                }
                let t = self.active_thickness;
                self.make_panel_obj(
                    "front",
                    args[0].as_num(),
                    args[1].as_num(),
                    args[4].as_num(),
                    args[2].as_num(),
                    args[3].as_num(),
                    args[4].as_num() + t,
                    t,
                )
            }
            BuiltinFn::AddPanel => {
                let (w, h) = if args.len() >= 2 {
                    (args[0].as_num(), args[1].as_num())
                } else {
                    (400.0, 300.0)
                };
                let t = self.active_thickness;
                self.make_panel_obj("front", 0.0, 0.0, 0.0, w, h, t, t)
            }
            BuiltinFn::AddFastener => {
                let name = args
                    .first()
                    .map(Val::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Fastener".to_owned());
                *self.hardware.entry(name).or_insert(0) += 1;
                Val::Undef
            }
            BuiltinFn::AddFurniture => {
                let name = args
                    .first()
                    .map(Val::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Hardware".to_owned());
                *self.hardware.entry(name).or_insert(0) += 1;
                Val::Undef
            }
        }
    }
}

struct Exec<'a> {
    toks: Vec<Tok>,
    pos: usize,
    env_id: usize,
    rt: &'a mut Runtime,
    ret: Val,
    has_ret: bool,
}

impl<'a> Exec<'a> {
    fn new(toks: Vec<Tok>, env_id: usize, rt: &'a mut Runtime) -> Self {
        Self {
            toks,
            pos: 0,
            env_id,
            rt,
            ret: Val::Undef,
            has_ret: false,
        }
    }

    fn peek(&self, off: isize) -> Tok {
        match self
            .pos
            .checked_add_signed(off)
            .and_then(|i| self.toks.get(i))
        {
            Some(t) => t.clone(),
            None => Tok {
                kind: TokKind::Eof,
                val: String::new(),
            },
        }
    }

    fn next(&mut self) -> Tok {
        let t = self.peek(0);
        if self.pos < self.toks.len() {
            self.pos += 1;
        }
        t
    }

    fn match_val(&mut self, val: &str) -> bool {
        if self.peek(0).val == val {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn skip_balanced(&mut self, open: &str, close: &str) -> Vec<Tok> {
        let start = self.pos;
        if self.peek(0).val != open {
            return Vec::new();
        }
        let mut depth = 0_usize;
        while self.peek(0).kind != TokKind::Eof {
            let t = self.next();
            if t.val == open {
                depth += 1;
            } else if t.val == close {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return self.toks[start + 1..self.pos - 1].to_vec();
                }
            }
        }
        Vec::new()
    }

    fn parse_param_list(&mut self) -> Vec<String> {
        let mut params = Vec::new();
        if !self.match_val("(") {
            return params;
        }
        while self.peek(0).kind != TokKind::Eof && self.peek(0).val != ")" {
            if self.peek(0).kind == TokKind::Ident {
                params.push(self.next().val);
            } else {
                let _ = self.next();
            }
            let _ = self.match_val(",");
        }
        let _ = self.match_val(")");
        params
    }

    fn hoist_functions(&mut self) {
        let saved = self.pos;
        let mut depth = 0_usize;
        while self.pos < self.toks.len() {
            let t = self.toks[self.pos].clone();
            if t.val == "{" {
                depth += 1;
                self.pos += 1;
                continue;
            }
            if t.val == "}" {
                depth = depth.saturating_sub(1);
                self.pos += 1;
                continue;
            }
            if depth == 0
                && t.kind == TokKind::Ident
                && t.val == "function"
                && self.peek(1).kind == TokKind::Ident
            {
                self.pos += 1;
                let name = self.next().val;
                let params = self.parse_param_list();
                let body = self.skip_balanced("{", "}");
                let env_id = self.env_id;
                self.rt.env_define(
                    env_id,
                    &name,
                    Val::Func(FuncDef {
                        params,
                        body,
                        env_id,
                    }),
                );
                continue;
            }
            self.pos += 1;
        }
        self.pos = saved;
    }

    fn run_block(&mut self, mut toks: Vec<Tok>, env_id: usize) -> Val {
        if !self.rt.enter_depth() {
            return Val::Undef;
        }
        toks.push(Tok {
            kind: TokKind::Eof,
            val: String::new(),
        });
        let mut sub = Exec::new(toks, env_id, self.rt);
        sub.hoist_functions();
        while sub.peek(0).kind != TokKind::Eof && !sub.has_ret && sub.rt.step() {
            sub.exec_stmt();
        }
        let out = if sub.has_ret { sub.ret } else { Val::Undef };
        self.rt.leave_depth();
        out
    }

    fn exec_stmt(&mut self) {
        if !self.rt.step() || !self.rt.enter_depth() {
            return;
        }
        self.exec_stmt_inner();
        self.rt.leave_depth();
    }

    fn exec_stmt_inner(&mut self) {
        let t = self.peek(0);
        if t.kind == TokKind::Eof {
            return;
        }
        if t.val == ";" {
            let _ = self.next();
            return;
        }
        if t.val == "{" {
            let mut body = self.skip_balanced("{", "}");
            body.push(Tok {
                kind: TokKind::Eof,
                val: String::new(),
            });
            let mut sub = Exec::new(body, self.env_id, self.rt);
            while sub.peek(0).kind != TokKind::Eof && !sub.has_ret && sub.rt.step() {
                sub.exec_stmt();
            }
            if sub.has_ret {
                self.has_ret = true;
                self.ret = sub.ret;
            }
            return;
        }
        if t.kind == TokKind::Ident {
            match t.val.as_str() {
                "var" | "let" | "const" => {
                    let _ = self.next();
                    while self.peek(0).kind != TokKind::Eof {
                        let name_tok = self.next();
                        let val = if self.match_val("=") {
                            self.eval_expr()
                        } else {
                            Val::Undef
                        };
                        if name_tok.kind == TokKind::Ident {
                            self.rt.env_define(self.env_id, &name_tok.val, val);
                        }
                        if !self.match_val(",") {
                            break;
                        }
                    }
                    let _ = self.match_val(";");
                    return;
                }
                "function" => {
                    let _ = self.next();
                    let name = if self.peek(0).kind == TokKind::Ident {
                        self.next().val
                    } else {
                        String::new()
                    };
                    let params = self.parse_param_list();
                    let body = self.skip_balanced("{", "}");
                    if !name.is_empty() {
                        let env_id = self.env_id;
                        self.rt.env_define(
                            env_id,
                            &name,
                            Val::Func(FuncDef {
                                params,
                                body,
                                env_id,
                            }),
                        );
                    }
                    return;
                }
                "return" => {
                    let _ = self.next();
                    let next_tok = self.peek(0);
                    self.ret = if next_tok.val != ";"
                        && next_tok.val != "}"
                        && next_tok.kind != TokKind::Eof
                    {
                        self.eval_expr()
                    } else {
                        Val::Undef
                    };
                    self.has_ret = true;
                    let _ = self.match_val(";");
                    return;
                }
                "if" => {
                    let _ = self.next();
                    let _ = self.match_val("(");
                    let cond = self.eval_expr();
                    let _ = self.match_val(")");
                    if cond.truthy() {
                        self.exec_stmt();
                        if self.peek(0).kind == TokKind::Ident && self.peek(0).val == "else" {
                            let _ = self.next();
                            self.skip_stmt();
                        }
                    } else {
                        self.skip_stmt();
                        if self.peek(0).kind == TokKind::Ident && self.peek(0).val == "else" {
                            let _ = self.next();
                            self.exec_stmt();
                        }
                    }
                    return;
                }
                "for" => {
                    self.exec_for();
                    return;
                }
                _ => {}
            }
        }
        let _ = self.eval_expr();
        let _ = self.match_val(";");
    }

    fn exec_for(&mut self) {
        let _ = self.next();
        if !self.match_val("(") {
            return;
        }
        let prev_env = self.env_id;
        let loop_env = self.rt.new_env(Some(prev_env));
        self.env_id = loop_env;
        if self.peek(0).val == ";" {
            let _ = self.next();
        } else {
            self.exec_stmt();
        }
        let cond_start = self.pos;
        while self.peek(0).kind != TokKind::Eof && self.peek(0).val != ";" {
            let _ = self.next();
        }
        let cond_toks = self.toks[cond_start..self.pos].to_vec();
        let _ = self.match_val(";");
        let step_start = self.pos;
        let mut depth = 0_usize;
        while self.peek(0).kind != TokKind::Eof {
            let v = self.peek(0).val;
            if v == "(" {
                depth += 1;
            } else if v == ")" {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            let _ = self.next();
        }
        let step_toks = self.toks[step_start..self.pos].to_vec();
        let _ = self.match_val(")");
        let body_toks = if self.peek(0).val == "{" {
            self.skip_balanced("{", "}")
        } else {
            let b_start = self.pos;
            self.skip_stmt();
            self.toks[b_start..self.pos].to_vec()
        };
        let mut completed = false;
        let mut it = 0_usize;
        while it < MAX_BAZIS_LOOP_ITERS && self.rt.step() && !self.has_ret {
            it += 1;
            if !cond_toks.is_empty() {
                let mut ct = cond_toks.clone();
                ct.push(Tok {
                    kind: TokKind::Eof,
                    val: String::new(),
                });
                let mut ce = Exec::new(ct, loop_env, self.rt);
                if !ce.eval_expr().truthy() {
                    completed = true;
                    break;
                }
            }
            let mut bt = body_toks.clone();
            bt.push(Tok {
                kind: TokKind::Eof,
                val: String::new(),
            });
            let mut be = Exec::new(bt, loop_env, self.rt);
            while be.peek(0).kind != TokKind::Eof && !be.has_ret && be.rt.step() {
                be.exec_stmt();
            }
            if be.has_ret {
                self.has_ret = true;
                self.ret = be.ret;
                completed = true;
                break;
            }
            if !step_toks.is_empty() {
                let mut st = step_toks.clone();
                st.push(Tok {
                    kind: TokKind::Eof,
                    val: String::new(),
                });
                let mut se = Exec::new(st, loop_env, self.rt);
                let _ = se.eval_expr();
            }
        }
        if !completed && !self.has_ret && self.rt.err.is_none() {
            self.rt.fail(format!(
                "Bazis script loop exceeded iteration limit ({MAX_BAZIS_LOOP_ITERS})"
            ));
        }
        self.env_id = prev_env;
    }

    fn skip_stmt(&mut self) {
        if !self.rt.enter_depth() {
            return;
        }
        if self.peek(0).val == "{" {
            let _ = self.skip_balanced("{", "}");
            self.rt.leave_depth();
            return;
        }
        if self.peek(0).kind == TokKind::Ident && self.peek(0).val == "if" {
            let _ = self.next();
            let _ = self.skip_balanced("(", ")");
            self.skip_stmt();
            if self.peek(0).kind == TokKind::Ident && self.peek(0).val == "else" {
                let _ = self.next();
                self.skip_stmt();
            }
            self.rt.leave_depth();
            return;
        }
        let (mut depth_p, mut depth_b) = (0_usize, 0_usize);
        while self.peek(0).kind != TokKind::Eof {
            let t = self.next();
            match t.val.as_str() {
                "(" => depth_p += 1,
                ")" => depth_p = depth_p.saturating_sub(1),
                "{" => depth_b += 1,
                "}" => depth_b = depth_b.saturating_sub(1),
                ";" if depth_p == 0 && depth_b == 0 => break,
                _ => {}
            }
        }
        self.rt.leave_depth();
    }

    fn eval_expr(&mut self) -> Val {
        self.eval_assign()
    }

    fn eval_assign(&mut self) -> Val {
        if !self.rt.step() || !self.rt.enter_depth() {
            return Val::Undef;
        }
        let out = self.eval_assign_inner();
        self.rt.leave_depth();
        out
    }

    fn eval_assign_inner(&mut self) -> Val {
        let saved = self.pos;
        if self.peek(0).kind == TokKind::Ident {
            let name = self.next().val;
            let op = self.peek(0).val;
            if matches!(op.as_str(), "=" | "+=" | "-=" | "*=" | "/=") {
                let _ = self.next();
                let rhs = self.eval_assign();
                let cur = self.rt.env_get(self.env_id, &name);
                let res = match op.as_str() {
                    "+=" => {
                        if cur.is_str() || rhs.is_str() {
                            self.rt.alloc_str(cur.as_str() + &rhs.as_str())
                        } else {
                            Val::Number(cur.as_num() + rhs.as_num())
                        }
                    }
                    "-=" => Val::Number(cur.as_num() - rhs.as_num()),
                    "*=" => Val::Number(cur.as_num() * rhs.as_num()),
                    "/=" => {
                        let d = rhs.as_num();
                        Val::Number(if d == 0.0 { 0.0 } else { cur.as_num() / d })
                    }
                    _ => rhs,
                };
                self.rt.env_set(self.env_id, &name, res.clone());
                return res;
            }
            if self.peek(0).val == "."
                && self.peek(1).kind == TokKind::Ident
                && self.peek(2).val == "="
            {
                let _ = self.next();
                let prop = self.next().val;
                let _ = self.next();
                let rhs = self.eval_assign();
                if let Val::Obj(obj_id) = self.rt.env_get(self.env_id, &name) {
                    if let Some(obj) = self.rt.objs.get_mut(obj_id) {
                        obj.insert(prop.clone(), rhs.clone());
                    }
                    if name == "ActiveMaterial" && prop == "Thickness" && rhs.as_num() > 0.0 {
                        self.rt.active_thickness = rhs.as_num();
                    }
                    if name == "ActiveMaterial" && prop == "Name" {
                        let s = rhs.as_str();
                        if !s.is_empty() {
                            self.rt.active_mat_name = s;
                        }
                    }
                }
                return rhs;
            }
            self.pos = saved;
        }
        self.eval_ternary()
    }

    fn eval_ternary(&mut self) -> Val {
        let cond = self.eval_or();
        if self.match_val("?") {
            if cond.truthy() {
                let t_val = self.eval_expr();
                if self.match_val(":") {
                    self.eval_expr_skip();
                }
                return t_val;
            }
            self.eval_expr_skip();
            if self.match_val(":") {
                return self.eval_expr();
            }
            return Val::Undef;
        }
        cond
    }

    fn eval_expr_skip(&mut self) {
        let mut depth = 0_usize;
        while self.peek(0).kind != TokKind::Eof {
            let v = self.peek(0).val;
            if matches!(v.as_str(), "(" | "[" | "{") {
                depth += 1;
            } else if matches!(v.as_str(), ")" | "]" | "}") {
                if depth == 0 {
                    return;
                }
                depth -= 1;
            } else if depth == 0 && matches!(v.as_str(), ":" | "," | ";") {
                return;
            }
            let _ = self.next();
        }
    }

    fn eval_or(&mut self) -> Val {
        let mut left = self.eval_and();
        while self.match_val("||") {
            let right = self.eval_and();
            if !left.truthy() {
                left = right;
            }
        }
        left
    }

    fn eval_and(&mut self) -> Val {
        let mut left = self.eval_equality();
        while self.match_val("&&") {
            let right = self.eval_equality();
            if left.truthy() {
                left = right;
            }
        }
        left
    }

    fn eval_equality(&mut self) -> Val {
        let mut left = self.eval_compare();
        loop {
            let op = self.peek(0).val;
            if !matches!(op.as_str(), "==" | "===" | "!=" | "!==") {
                break;
            }
            let _ = self.next();
            let right = self.eval_compare();
            let mut eq = if left.is_str() || right.is_str() {
                left.as_str() == right.as_str()
            } else {
                (left.as_num() - right.as_num()).abs() == 0.0
                    && !left.as_num().is_nan()
                    && !right.as_num().is_nan()
            };
            if op == "!=" || op == "!==" {
                eq = !eq;
            }
            left = Val::Bool(eq);
        }
        left
    }

    fn eval_compare(&mut self) -> Val {
        let mut left = self.eval_add();
        loop {
            let op = self.peek(0).val;
            if !matches!(op.as_str(), "<" | "<=" | ">" | ">=") {
                break;
            }
            let _ = self.next();
            let right = self.eval_add();
            let (a, b) = (left.as_num(), right.as_num());
            left = Val::Bool(match op.as_str() {
                "<" => a < b,
                "<=" => a <= b,
                ">" => a > b,
                ">=" => a >= b,
                _ => false,
            });
        }
        left
    }

    fn eval_add(&mut self) -> Val {
        let mut left = self.eval_mul();
        loop {
            let op = self.peek(0).val;
            if op != "+" && op != "-" {
                break;
            }
            let _ = self.next();
            let right = self.eval_mul();
            if op == "+" {
                left = if left.is_str() || right.is_str() {
                    self.rt.alloc_str(left.as_str() + &right.as_str())
                } else {
                    Val::Number(left.as_num() + right.as_num())
                };
            } else {
                left = Val::Number(left.as_num() - right.as_num());
            }
        }
        left
    }

    fn eval_mul(&mut self) -> Val {
        let mut left = self.eval_unary();
        loop {
            let op = self.peek(0).val;
            if !matches!(op.as_str(), "*" | "/" | "%") {
                break;
            }
            let _ = self.next();
            let right = self.eval_unary();
            let (a, b) = (left.as_num(), right.as_num());
            left = Val::Number(match op.as_str() {
                "*" => a * b,
                "/" => {
                    if b == 0.0 {
                        0.0
                    } else {
                        a / b
                    }
                }
                "%" => {
                    if b == 0.0 {
                        0.0
                    } else {
                        a % b
                    }
                }
                _ => 0.0,
            });
        }
        left
    }

    fn eval_unary(&mut self) -> Val {
        if !self.rt.enter_depth() {
            return Val::Undef;
        }
        let out = if self.match_val("!") {
            Val::Bool(!self.eval_unary().truthy())
        } else if self.match_val("-") {
            Val::Number(-self.eval_unary().as_num())
        } else if self.match_val("+") {
            Val::Number(self.eval_unary().as_num())
        } else if self.peek(0).kind == TokKind::Ident && self.peek(0).val == "new" {
            let _ = self.next();
            self.eval_postfix()
        } else {
            self.eval_postfix()
        };
        self.rt.leave_depth();
        out
    }

    fn eval_postfix(&mut self) -> Val {
        let mut parent: Option<Val> = None;
        let mut val = self.eval_primary();
        loop {
            if self.match_val(".") {
                let prop = self.next().val;
                parent = Some(val.clone());
                val = if let Val::Obj(id) = val {
                    self.rt
                        .objs
                        .get(id)
                        .and_then(|m| m.get(&prop))
                        .cloned()
                        .unwrap_or(Val::Undef)
                } else {
                    Val::Undef
                };
                continue;
            }
            if self.match_val("(") {
                let mut args = Vec::new();
                while self.peek(0).kind != TokKind::Eof && self.peek(0).val != ")" {
                    args.push(self.eval_expr());
                    if !self.match_val(",") {
                        break;
                    }
                }
                let _ = self.match_val(")");
                val = self.call_val(&val, &args, parent.as_ref());
                parent = None;
                continue;
            }
            if self.match_val("++") || self.match_val("--") {
                return Val::Number(val.as_num());
            }
            break;
        }
        val
    }

    fn call_val(&mut self, fn_val: &Val, args: &[Val], self_val: Option<&Val>) -> Val {
        if !self.rt.step() {
            return Val::Undef;
        }
        match fn_val {
            Val::Builtin(b) => self.rt.call_builtin(*b, args, self_val),
            Val::Func(f) => {
                let call_env = self.rt.new_env(Some(f.env_id));
                for (i, p) in f.params.iter().enumerate() {
                    let arg = args.get(i).cloned().unwrap_or(Val::Undef);
                    self.rt.env_define(call_env, p, arg);
                }
                self.run_block(f.body.clone(), call_env)
            }
            _ => Val::Undef,
        }
    }

    fn eval_primary(&mut self) -> Val {
        let t = self.peek(0);
        match t.kind {
            TokKind::Num => {
                let _ = self.next();
                Val::Number(t.val.parse::<f64>().unwrap_or(0.0))
            }
            TokKind::Str => {
                let _ = self.next();
                Val::Str(t.val)
            }
            TokKind::Ident => {
                let _ = self.next();
                match t.val.as_str() {
                    "true" => Val::Bool(true),
                    "false" => Val::Bool(false),
                    "null" | "undefined" => Val::Undef,
                    "function" => {
                        if self.peek(0).kind == TokKind::Ident {
                            let _ = self.next();
                        }
                        let params = self.parse_param_list();
                        let body = self.skip_balanced("{", "}");
                        Val::Func(FuncDef {
                            params,
                            body,
                            env_id: self.env_id,
                        })
                    }
                    _ => {
                        if self.peek(0).val == "++" {
                            let _ = self.next();
                            let cur = self.rt.env_get(self.env_id, &t.val).as_num();
                            self.rt.env_set(self.env_id, &t.val, Val::Number(cur + 1.0));
                            return Val::Number(cur);
                        }
                        if self.peek(0).val == "--" {
                            let _ = self.next();
                            let cur = self.rt.env_get(self.env_id, &t.val).as_num();
                            self.rt.env_set(self.env_id, &t.val, Val::Number(cur - 1.0));
                            return Val::Number(cur);
                        }
                        self.rt.env_get(self.env_id, &t.val)
                    }
                }
            }
            TokKind::Punct => {
                if t.val == "(" {
                    let _ = self.next();
                    let v = self.eval_expr();
                    let _ = self.match_val(")");
                    return v;
                }
                if t.val == "[" {
                    let _ = self.skip_balanced("[", "]");
                    return Val::Obj(self.rt.new_obj(HashMap::new()));
                }
                if t.val == "{" {
                    let _ = self.skip_balanced("{", "}");
                    return Val::Obj(self.rt.new_obj(HashMap::new()));
                }
                let _ = self.next();
                Val::Undef
            }
            TokKind::Eof => {
                let _ = self.next();
                Val::Undef
            }
        }
    }
}

fn hint_thick_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:материал|толщин|thickness|material)[^0-9\n]{0,20}(\d+(?:[.,]\d+)?)\s*(?:мм|mm)").ok()).as_ref()
}

#[allow(clippy::too_many_lines)]
pub fn inspect_bazis_script(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let src = String::from_utf8_lossy(&data);
    if !detect_bazis_script(&src) {
        return Err(FormatError::from("script does not use Bazis-Mebelshchik panel API (AddVertPanel / AddHorizPanel / AddFrontPanel / AddPanel / BeginBlock)".to_owned()));
    }

    let mut default_thick = 16.0_f64;
    if let Some(re) = hint_thick_regex()
        && let Some(cap) = re.captures(&src)
        && let Some(m) = cap.get(1)
        && let Ok(v) = m.as_str().replace(',', ".").parse::<f64>()
        && v > 0.0
        && v <= 100.0
    {
        default_thick = v;
    }

    let mut rt = Runtime::new(default_thick);
    let root_env = rt.new_env(None);

    let mut active_mat_props = HashMap::new();
    active_mat_props.insert("Thickness".to_owned(), Val::Number(default_thick));
    active_mat_props.insert("Name".to_owned(), Val::Str(rt.active_mat_name.clone()));
    active_mat_props.insert("Make".to_owned(), Val::Builtin(BuiltinFn::ActiveMatMake));
    let active_mat_obj = rt.new_obj(active_mat_props);
    rt.active_mat_obj = active_mat_obj;
    rt.env_define(root_env, "ActiveMaterial", Val::Obj(active_mat_obj));
    rt.env_define(
        root_env,
        "SetActiveMaterial",
        Val::Builtin(BuiltinFn::SetActiveMaterial),
    );

    let mut math_props = HashMap::new();
    math_props.insert("abs".to_owned(), Val::Builtin(BuiltinFn::MathAbs));
    math_props.insert("min".to_owned(), Val::Builtin(BuiltinFn::MathMin));
    math_props.insert("max".to_owned(), Val::Builtin(BuiltinFn::MathMax));
    math_props.insert("round".to_owned(), Val::Builtin(BuiltinFn::MathRound));
    math_props.insert("floor".to_owned(), Val::Builtin(BuiltinFn::MathFloor));
    math_props.insert("ceil".to_owned(), Val::Builtin(BuiltinFn::MathCeil));
    math_props.insert("sqrt".to_owned(), Val::Builtin(BuiltinFn::MathSqrt));
    math_props.insert("PI".to_owned(), Val::Number(std::f64::consts::PI));
    let math_obj = rt.new_obj(math_props);
    rt.env_define(root_env, "Math", Val::Obj(math_obj));

    let mut action_props = HashMap::new();
    action_props.insert("Finish".to_owned(), Val::Builtin(BuiltinFn::Noop));
    let action_obj = rt.new_obj(action_props);
    rt.env_define(root_env, "Action", Val::Obj(action_obj));

    rt.env_define(root_env, "ViewAll", Val::Builtin(BuiltinFn::Noop));
    rt.env_define(root_env, "alert", Val::Builtin(BuiltinFn::Noop));
    rt.env_define(root_env, "BeginBlock", Val::Builtin(BuiltinFn::BeginBlock));
    rt.env_define(root_env, "EndBlock", Val::Builtin(BuiltinFn::EndBlock));
    rt.env_define(
        root_env,
        "AddVertPanel",
        Val::Builtin(BuiltinFn::AddVertPanel),
    );
    rt.env_define(
        root_env,
        "AddHorizPanel",
        Val::Builtin(BuiltinFn::AddHorizPanel),
    );
    rt.env_define(
        root_env,
        "AddFrontPanel",
        Val::Builtin(BuiltinFn::AddFrontPanel),
    );
    rt.env_define(root_env, "AddPanel", Val::Builtin(BuiltinFn::AddPanel));
    rt.env_define(
        root_env,
        "AddFastener",
        Val::Builtin(BuiltinFn::AddFastener),
    );
    rt.env_define(
        root_env,
        "AddFurniture",
        Val::Builtin(BuiltinFn::AddFurniture),
    );

    let toks = lex_bazis_js(&src)?;
    {
        let mut ex = Exec::new(toks, root_env, &mut rt);
        ex.hoist_functions();
        while ex.peek(0).kind != TokKind::Eof && !ex.has_ret && ex.rt.step() {
            ex.exec_stmt();
        }
    }

    if let Some(err) = rt.err {
        return Err(FormatError::from(err));
    }
    if rt.panels.is_empty() {
        return Err(FormatError::from(
            "Bazis script executed with zero generated panels".to_owned(),
        ));
    }

    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let stem = base
        .rfind('.')
        .map_or(base, |idx| if idx == 0 { base } else { &base[..idx] });
    let mut comp = CompanionCollector::new(dir);
    let mut cutlist_by_name: HashMap<String, CutlistRow> = HashMap::new();
    let mut companion_cutlist_name = String::new();
    for cand in [format!("{stem}.csv"), format!("{stem}.CSV")] {
        match comp.read_authorized(dir, &cand) {
            Ok(Some((rel, raw_csv))) => match parse_furniture_csv_bytes(&raw_csv) {
                Ok(rows) => {
                    companion_cutlist_name = rel;
                    for r in rows {
                        cutlist_by_name.insert(r.name.trim().to_lowercase(), r);
                    }
                    break;
                }
                Err(e) if e.as_str() == ERR_NOT_CUTLIST_CSV => {}
                Err(e) => return Err(e),
            },
            Ok(None) => {}
            Err(e) if e.is_unauthorized() => {}
            Err(e) => return Err(FormatError::from(e.into_message())),
        }
    }
    s.companions = comp.list();
    s.verified_companions = comp.verified_list();

    let mut panels = Vec::with_capacity(rt.panels.len());
    for p in &rt.panels {
        let obj = rt.objs.get(p.obj_id);
        let mut name = obj.and_then(|m| m.get("Name")).map_or_default(Val::as_str);
        if name.is_empty() {
            name.clone_from(&p.id);
        }
        let mut mat = obj
            .and_then(|m| m.get("MaterialName"))
            .map_or_default(Val::as_str);
        if mat.is_empty() {
            mat.clone_from(&p.material);
        }
        let mut thick = obj
            .and_then(|m| m.get("Thickness"))
            .map_or(0.0, Val::as_num);
        if !is_finite(thick) || thick <= 0.0 {
            thick = p.thickness;
        }
        let dx = (p.x2 - p.x1).abs();
        let dy = (p.y2 - p.y1).abs();
        let dz = (p.z2 - p.z1).abs();
        let (mut len_mm, mut wid_mm) = match p.orientation {
            "vertical" => (dy, dz),
            "horizontal" => (dx, dz),
            _ => (dx, dy),
        };
        if len_mm < wid_mm {
            std::mem::swap(&mut len_mm, &mut wid_mm);
        }
        let mut edge_spec = if p.butts.is_empty() {
            String::new()
        } else {
            p.butts.join(", ")
        };
        let mut edge_sides = i32::try_from(p.butts.len()).unwrap_or(i32::MAX);
        let mut note = String::new();

        if let Some(row) = cutlist_by_name.get(&name.trim().to_lowercase()) {
            if !row.decor.is_empty() {
                mat.clone_from(&row.decor);
            }
            if row.thickness_mm > 0.0 {
                thick = row.thickness_mm;
            }
            if !row.edge_banding.is_empty() {
                edge_spec.clone_from(&row.edge_banding);
                edge_sides = infer_edge_sides(&edge_spec);
            }
            note.clone_from(&row.note);
        }
        let col = guess_decor_color(&mat).hex;
        let grain = infer_grain(&mat);
        validate_bazis_panel_strings(&name, &p.block, &mat, &edge_spec, &note)?;
        let area_m2 = round3((len_mm * wid_mm) / 1_000_000.0);
        let edge_len_m = compute_edge_length_m(len_mm, wid_mm, edge_sides);
        panels.push(FurniturePanelSummary {
            id: p.id.clone(),
            name,
            block: p.block.clone(),
            orientation: p.orientation.to_owned(),
            min_mm: [round2(p.x1), round2(-p.z2), round2(p.y1)],
            max_mm: [round2(p.x2), round2(-p.z1), round2(p.y2)],
            length_mm: round2(len_mm),
            width_mm: round2(wid_mm),
            thickness_mm: round2(thick),
            material: mat,
            color: col.to_owned(),
            grain,
            edge_banding: edge_spec,
            edge_sides,
            edge_length_m: edge_len_m,
            area_m2,
            note,
        });
    }

    finalize_furniture_summary(
        s,
        "bazis-script",
        &rt.project_name,
        default_thick,
        &companion_cutlist_name,
        rt.block_order,
        &rt.hardware,
        panels,
    )
}
