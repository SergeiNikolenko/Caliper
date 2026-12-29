//! High-performance `SoA` mesh geometry accumulator and manifold analyzer.

use crate::error::{FormatError, FormatResult};
use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::sanitize::{ensure_finite_all, is_finite, round2, round3};
use crate::types::{ManifoldReport, Summary};

pub const MAX_MANIFOLD_TRIANGLES: usize = 250_000;
const MAX_CONTAINMENT_TRI_CHECKS: usize = 5_000_000;

pub const MATERIAL_DENSITIES: &[(&str, f64)] = &[
    ("PLA", 1.24),
    ("PETG", 1.27),
    ("ABS", 1.04),
    ("ASA", 1.07),
    ("TPU", 1.21),
    ("PA", 1.14),
    ("PA-CF", 1.22),
    ("PC", 1.20),
    ("RESIN", 1.18),
];

pub type Vec3 = [f64; 3];

#[must_use]
pub fn is_finite_vec3(v: Vec3) -> bool {
    is_finite(v[0]) && is_finite(v[1]) && is_finite(v[2])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct QuantKey {
    x: i64,
    y: i64,
    z: i64,
}

#[inline]
fn quantize(v: Vec3) -> QuantKey {
    const SCALE: f64 = 1e4;
    QuantKey {
        x: (v[0] * SCALE).round() as i64,
        y: (v[1] * SCALE).round() as i64,
        z: (v[2] * SCALE).round() as i64,
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct EdgeDir {
    fwd: u32,
    rev: u32,
}

#[inline]
fn make_directed_edge(u: u32, v: u32) -> (u64, bool) {
    if u < v {
        ((u64::from(u) << 32) | u64::from(v), true)
    } else {
        ((u64::from(v) << 32) | u64::from(u), false)
    }
}

const CONTAINMENT_RAYS: [Vec3; 3] = [
    [1.0, 0.371_390_676_354_103_7, 0.218_217_890_235_992_4],
    [0.287_347_885_566_345_4, 1.0, 0.419_313_934_688_767_3],
    [0.196_116_135_138_184_04, 0.490_290_337_845_460_1, 1.0],
];

#[derive(Debug)]
pub struct MeshAccum {
    min: Vec3,
    max: Vec3,
    pub has_verts: bool,
    pub triangles: usize,
    pub area_mm2: f64,
    pub signed_vol_mm3: f64,
    edges: FxHashMap<u64, EdgeDir>,
    vert_ids: FxHashMap<QuantKey, u32>,
    uf_parent: Vec<u32>,
    tri_v_idx: Vec<u32>,
    tri_signed_vol: Vec<f64>,
    tri_verts: Vec<[Vec3; 3]>,
    pub track_edges: bool,
    edge_budget_exceeded: bool,
    pub non_finite: bool,
}

struct ShellInfo {
    vol: f64,
    min: Vec3,
    max: Vec3,
    tri_indices: Vec<usize>,
}

#[derive(Clone, Copy)]
pub(crate) enum EdgeTracking {
    Disabled,
    Enabled,
}

impl MeshAccum {
    #[must_use]
    pub fn bounds_min(&self) -> Vec3 {
        self.min
    }

    #[must_use]
    pub fn bounds_max(&self) -> Vec3 {
        self.max
    }

    pub fn mark_edge_budget_exceeded(&mut self) {
        self.edge_budget_exceeded = true;
    }

    pub(crate) fn new(tracking: EdgeTracking) -> Self {
        let track_edges = matches!(tracking, EdgeTracking::Enabled);
        let mut edges = FxHashMap::default();
        let mut vert_ids = FxHashMap::default();
        if track_edges {
            edges.reserve(1024);
            vert_ids.reserve(1024);
        }
        Self {
            min: [f64::INFINITY; 3],
            max: [f64::NEG_INFINITY; 3],
            has_verts: false,
            triangles: 0,
            area_mm2: 0.0,
            signed_vol_mm3: 0.0,
            edges,
            vert_ids,
            uf_parent: Vec::new(),
            tri_v_idx: Vec::new(),
            tri_signed_vol: Vec::new(),
            tri_verts: Vec::new(),
            track_edges,
            edge_budget_exceeded: false,
            non_finite: false,
        }
    }

    pub fn reserve_triangles(&mut self, count: usize) {
        if self.track_edges && count <= MAX_MANIFOLD_TRIANGLES {
            let cap = count.min(MAX_MANIFOLD_TRIANGLES);
            self.tri_v_idx.reserve(cap);
            self.tri_signed_vol.reserve(cap);
            self.tri_verts.reserve(cap);
            self.edges
                .reserve(cap.saturating_add(cap >> 1).saturating_add(64));
            let v_est = (cap >> 1).saturating_add(64);
            self.vert_ids.reserve(v_est);
            self.uf_parent.reserve(v_est);
        }
    }

    #[inline]
    fn intern_vert(&mut self, q: QuantKey) -> u32 {
        let uf = &mut self.uf_parent;
        *self.vert_ids.entry(q).or_insert_with(|| {
            let id = uf.len() as u32;
            uf.push(id);
            id
        })
    }

    #[inline]
    fn uf_find(&mut self, mut x: u32) -> u32 {
        while self.uf_parent[x as usize] != x {
            let grand = self.uf_parent[self.uf_parent[x as usize] as usize];
            self.uf_parent[x as usize] = grand;
            x = grand;
        }
        x
    }

    #[inline]
    fn uf_union(&mut self, a: u32, b: u32) {
        let ra = self.uf_find(a);
        let rb = self.uf_find(b);
        if ra != rb {
            self.uf_parent[rb as usize] = ra;
        }
    }

    #[inline]
    fn record_directed_edge(&mut self, u: u32, v: u32) {
        if u == v {
            return;
        }
        let (ek, is_fwd) = make_directed_edge(u, v);
        let ed = self.edges.entry(ek).or_default();
        if is_fwd {
            ed.fwd = ed.fwd.saturating_add(1);
        } else {
            ed.rev = ed.rev.saturating_add(1);
        }
    }

    #[inline]
    pub fn expand(&mut self, v: Vec3) -> FormatResult<()> {
        if !is_finite_vec3(v) {
            self.non_finite = true;
            return Err(FormatError::from(
                "model contains non-finite vertex coordinates".to_owned(),
            ));
        }
        self.has_verts = true;
        for i in 0..3 {
            if v[i] < self.min[i] {
                self.min[i] = v[i];
            }
            if v[i] > self.max[i] {
                self.max[i] = v[i];
            }
        }
        Ok(())
    }

    pub fn add_tri(&mut self, a: Vec3, b: Vec3, c: Vec3) -> FormatResult<()> {
        self.expand(a)?;
        self.expand(b)?;
        self.expand(c)?;
        self.triangles += 1;

        let cx = b[1] * c[2] - b[2] * c[1];
        let cy = b[2] * c[0] - b[0] * c[2];
        let cz = b[0] * c[1] - b[1] * c[0];
        let tri_vol = (a[0] * cx + a[1] * cy + a[2] * cz) / 6.0;
        self.signed_vol_mm3 += tri_vol;

        let (abx, aby, abz) = (b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        let (acx, acy, acz) = (c[0] - a[0], c[1] - a[1], c[2] - a[2]);
        let nx = aby * acz - abz * acy;
        let ny = abz * acx - abx * acz;
        let nz = abx * acy - aby * acx;
        self.area_mm2 += 0.5 * (nx * nx + ny * ny + nz * nz).sqrt();

        if self.track_edges {
            if self.triangles > MAX_MANIFOLD_TRIANGLES {
                self.track_edges = false;
                self.edge_budget_exceeded = true;
                self.edges.clear();
                self.edges.shrink_to_fit();
                self.vert_ids.clear();
                self.vert_ids.shrink_to_fit();
                self.uf_parent.clear();
                self.uf_parent.shrink_to_fit();
                self.tri_v_idx.clear();
                self.tri_signed_vol.clear();
                self.tri_verts.clear();
                self.tri_verts.shrink_to_fit();
                return Ok(());
            }
            let ia = self.intern_vert(quantize(a));
            let ib = self.intern_vert(quantize(b));
            let ic = self.intern_vert(quantize(c));
            self.record_directed_edge(ia, ib);
            self.record_directed_edge(ib, ic);
            self.record_directed_edge(ic, ia);
            self.uf_union(ia, ib);
            self.uf_union(ib, ic);
            self.tri_v_idx.push(ia);
            self.tri_signed_vol.push(tri_vol);
            self.tri_verts.push([a, b, c]);
        }
        Ok(())
    }

    fn ray_hits_tri(orig: Vec3, dir: Vec3, v0: Vec3, v1: Vec3, v2: Vec3) -> bool {
        const EPS: f64 = 1e-11;
        let (e1x, e1y, e1z) = (v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]);
        let (e2x, e2y, e2z) = (v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]);
        let hx = dir[1] * e2z - dir[2] * e2y;
        let hy = dir[2] * e2x - dir[0] * e2z;
        let hz = dir[0] * e2y - dir[1] * e2x;
        let det = e1x * hx + e1y * hy + e1z * hz;
        if det > -EPS && det < EPS {
            return false;
        }
        let inv_det = 1.0 / det;
        let (sx, sy, sz) = (orig[0] - v0[0], orig[1] - v0[1], orig[2] - v0[2]);
        let bary_u = inv_det * (sx * hx + sy * hy + sz * hz);
        if !(0.0..=1.0).contains(&bary_u) {
            return false;
        }
        let qx = sy * e1z - sz * e1y;
        let qy = sz * e1x - sx * e1z;
        let qz = sx * e1y - sy * e1x;
        let bary_v = inv_det * (dir[0] * qx + dir[1] * qy + dir[2] * qz);
        if bary_v < 0.0 || bary_u + bary_v > 1.0 {
            return false;
        }
        let hit_t = inv_det * (e2x * qx + e2y * qy + e2z * qz);
        hit_t > 1e-7
    }

    fn point_inside_shell(&self, p: Vec3, tri_indices: &[usize]) -> bool {
        let mut inside_votes = 0usize;
        for dir in CONTAINMENT_RAYS {
            let mut hits = 0usize;
            for &idx in tri_indices {
                let [va, vb, vc] = self.tri_verts[idx];
                if Self::ray_hits_tri(p, dir, va, vb, vc) {
                    hits += 1;
                }
            }
            if hits % 2 == 1 {
                inside_votes += 1;
            }
        }
        inside_votes >= 2
    }

    fn sample_shell_points(&self, tri_indices: &[usize]) -> Vec<Vec3> {
        let Some(&first_idx) = tri_indices.first() else {
            return Vec::new();
        };
        let [fa, fb, fc] = self.tri_verts[first_idx];
        let centroid = [
            (fa[0] + fb[0] + fc[0]) / 3.0,
            (fa[1] + fb[1] + fc[1]) / 3.0,
            (fa[2] + fb[2] + fc[2]) / 3.0,
        ];
        let mut extremes = [fa; 6];
        for &idx in tri_indices {
            for v in self.tri_verts[idx] {
                if v[0] < extremes[0][0] {
                    extremes[0] = v;
                }
                if v[0] > extremes[1][0] {
                    extremes[1] = v;
                }
                if v[1] < extremes[2][1] {
                    extremes[2] = v;
                }
                if v[1] > extremes[3][1] {
                    extremes[3] = v;
                }
                if v[2] < extremes[4][2] {
                    extremes[4] = v;
                }
                if v[2] > extremes[5][2] {
                    extremes[5] = v;
                }
            }
        }
        let mut pts = Vec::with_capacity(7);
        pts.push(centroid);
        for cand in extremes {
            let dup = pts.iter().any(|p| {
                (p[0] - cand[0]).abs() < 1e-9
                    && (p[1] - cand[1]).abs() < 1e-9
                    && (p[2] - cand[2]).abs() < 1e-9
            });
            if !dup {
                pts.push(cand);
            }
        }
        pts
    }

    #[must_use]
    pub fn compute_manifold(&mut self) -> ManifoldReport {
        if self.triangles == 0 {
            return ManifoldReport {
                status: "inapplicable".to_owned(),
                checked: false,
                reason: "no_triangles".to_owned(),
                ..ManifoldReport::default()
            };
        }
        if !self.track_edges {
            let reason = if self.edge_budget_exceeded {
                "exceeds_250k_triangles"
            } else {
                "unchecked"
            };
            return ManifoldReport {
                status: "unchecked".to_owned(),
                checked: false,
                reason: reason.to_owned(),
                ..ManifoldReport::default()
            };
        }
        let mut open_edges = 0usize;
        let mut non_manifold = 0usize;
        let mut inconsistent_winding = 0usize;
        for ed in self.edges.values() {
            let total = ed.fwd.saturating_add(ed.rev);
            if total == 1 {
                open_edges += 1;
            } else if total > 2 {
                non_manifold += 1;
            } else if total == 2 && (ed.fwd != 1 || ed.rev != 1) {
                inconsistent_winding += 1;
            }
        }

        let mut standalone_inverted_shell = false;
        let mut orientation_ambiguous = false;
        if open_edges == 0
            && non_manifold == 0
            && inconsistent_winding == 0
            && !self.tri_v_idx.is_empty()
        {
            let tri_count = self.tri_v_idx.len();
            let mut shell_vols: FxHashMap<u32, f64> = FxHashMap::default();
            for i in 0..tri_count {
                let root = self.uf_find(self.tri_v_idx[i]);
                *shell_vols.entry(root).or_insert(0.0) += self.tri_signed_vol[i];
            }
            let has_neg_shell = shell_vols.values().any(|&v| v < -1e-6);
            let mut shells: FxHashMap<u32, ShellInfo> = FxHashMap::default();
            if has_neg_shell {
                for i in 0..tri_count {
                    let root = self.uf_find(self.tri_v_idx[i]);
                    let [a, b, c] = self.tri_verts[i];
                    let tmin = [
                        a[0].min(b[0].min(c[0])),
                        a[1].min(b[1].min(c[1])),
                        a[2].min(b[2].min(c[2])),
                    ];
                    let tmax = [
                        a[0].max(b[0].max(c[0])),
                        a[1].max(b[1].max(c[1])),
                        a[2].max(b[2].max(c[2])),
                    ];
                    let tvol = self.tri_signed_vol[i];
                    let sh = shells.entry(root).or_insert_with(|| ShellInfo {
                        vol: 0.0,
                        min: tmin,
                        max: tmax,
                        tri_indices: Vec::new(),
                    });
                    for axis in 0..3 {
                        if tmin[axis] < sh.min[axis] {
                            sh.min[axis] = tmin[axis];
                        }
                        if tmax[axis] > sh.max[axis] {
                            sh.max[axis] = tmax[axis];
                        }
                    }
                    sh.vol += tvol;
                    sh.tri_indices.push(i);
                }
            }

            let mut shell_ids: Vec<u32> = shells.keys().copied().collect();
            shell_ids.sort_unstable();
            let mut containment_work = 0usize;
            for &id in &shell_ids {
                let Some(neg) = shells.get(&id) else {
                    continue;
                };
                if neg.vol >= -1e-6 {
                    continue;
                }
                let mut cand_pos: Vec<u32> = Vec::new();
                let mut cand_neg: Vec<u32> = Vec::new();
                for &other_id in &shell_ids {
                    if other_id == id {
                        continue;
                    }
                    let Some(other) = shells.get(&other_id) else {
                        continue;
                    };
                    if other.min[0] <= neg.min[0] + 1e-3
                        && other.max[0] >= neg.max[0] - 1e-3
                        && other.min[1] <= neg.min[1] + 1e-3
                        && other.max[1] >= neg.max[1] - 1e-3
                        && other.min[2] <= neg.min[2] + 1e-3
                        && other.max[2] >= neg.max[2] - 1e-3
                    {
                        if other.vol > 1e-6 {
                            cand_pos.push(other_id);
                        } else if other.vol < -1e-6 {
                            cand_neg.push(other_id);
                        }
                    }
                }
                if cand_pos.is_empty() {
                    standalone_inverted_shell = true;
                    break;
                }
                let samples = self.sample_shell_points(&neg.tri_indices);
                let mut cand_tris = 0usize;
                for &cid in cand_pos.iter().chain(cand_neg.iter()) {
                    if let Some(sh) = shells.get(&cid) {
                        cand_tris = cand_tris.saturating_add(sh.tri_indices.len());
                    }
                }
                containment_work = containment_work.saturating_add(
                    samples
                        .len()
                        .saturating_mul(cand_tris)
                        .saturating_mul(CONTAINMENT_RAYS.len()),
                );
                if containment_work > MAX_CONTAINMENT_TRI_CHECKS {
                    orientation_ambiguous = true;
                    break;
                }
                let mut all_inside = true;
                for pt in samples {
                    let mut enc_pos = 0usize;
                    for &cid in &cand_pos {
                        if let Some(pos) = shells.get(&cid)
                            && self.point_inside_shell(pt, &pos.tri_indices)
                        {
                            enc_pos += 1;
                        }
                    }
                    let mut enc_neg = 0usize;
                    for &cid in &cand_neg {
                        if let Some(oth) = shells.get(&cid)
                            && self.point_inside_shell(pt, &oth.tri_indices)
                        {
                            enc_neg += 1;
                        }
                    }
                    if enc_pos <= enc_neg {
                        all_inside = false;
                        break;
                    }
                }
                if !all_inside {
                    standalone_inverted_shell = true;
                    break;
                }
            }
        }

        let total_non_manifold = non_manifold + inconsistent_winding;
        let wt = open_edges == 0 && total_non_manifold == 0;
        let inv = self.signed_vol_mm3 < -1e-6
            || inconsistent_winding > 0
            || standalone_inverted_shell
            || orientation_ambiguous;
        let mut status = "watertight";
        let mut reason = "";
        if total_non_manifold > 0 {
            status = "non_manifold";
            if inconsistent_winding > 0 && non_manifold == 0 {
                reason = "inconsistent_winding";
            }
        } else if open_edges > 0 {
            status = "open";
        } else if orientation_ambiguous {
            reason = "ambiguous_shell_orientation";
        } else if standalone_inverted_shell && self.signed_vol_mm3 >= -1e-6 {
            reason = "inverted_shell";
        }
        ManifoldReport {
            status: status.to_owned(),
            checked: true,
            watertight: Some(wt),
            open_edges: Some(open_edges),
            non_manifold_edges: Some(total_non_manifold),
            inverted_winding: Some(inv),
            reason: reason.to_owned(),
        }
    }

    #[must_use]
    pub fn valid_solid_volume_cm3(&self, rep: &ManifoldReport) -> Option<f64> {
        if !rep.checked || rep.watertight != Some(true) {
            return None;
        }
        if rep.inverted_winding == Some(true) {
            return None;
        }
        if self.signed_vol_mm3 <= 1e-9 || !is_finite(self.signed_vol_mm3) {
            return None;
        }
        let vol = round3(self.signed_vol_mm3 / 1000.0);
        is_finite(vol).then_some(vol)
    }

    pub fn finalize_into(&mut self, s: &mut Summary) -> FormatResult<()> {
        if self.non_finite || !is_finite(self.area_mm2) || !is_finite(self.signed_vol_mm3) {
            return Err(FormatError::from(
                "model contains non-finite geometry values".to_owned(),
            ));
        }
        s.triangles = self.triangles;
        if !self.has_verts {
            s.manifold = Some(self.compute_manifold());
            return Ok(());
        }
        let bbox = [
            round3(self.min[0]),
            round3(self.min[1]),
            round3(self.min[2]),
            round3(self.max[0]),
            round3(self.max[1]),
            round3(self.max[2]),
        ];
        let dims = [
            round2(self.max[0] - self.min[0]),
            round2(self.max[1] - self.min[1]),
            round2(self.max[2] - self.min[2]),
        ];
        ensure_finite_all(&bbox)?;
        ensure_finite_all(&dims)?;
        s.bbox = Some(bbox);
        s.dimensions_mm = Some(dims);
        let rep = self.compute_manifold();
        if self.triangles > 0 {
            let surf = round2(self.area_mm2 / 100.0);
            ensure_finite_all(&[surf])?;
            s.surface_area_cm2 = Some(surf);
            if let Some(vol) = self.valid_solid_volume_cm3(&rep) {
                s.volume_cm3 = Some(vol);
                let mut masses = BTreeMap::new();
                for &(name, density) in MATERIAL_DENSITIES {
                    let mass = round2(vol * density);
                    ensure_finite_all(&[mass])?;
                    masses.insert(name.to_owned(), mass);
                }
                s.estimated_mass_g = masses;
            }
        }
        s.manifold = Some(rep);
        Ok(())
    }
}
