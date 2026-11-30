//! Reading the engine's SyncTeX output (`main.synctex.gz`): where on the PDF each source line of `main.tex` landed.
//!
//! Only forward search (source line -> PDF) is needed, at the level of whole typeset lines. A paragraph's line boxes
//! carry the source line where the paragraph *ended*, so they say nothing useful on their own; the kern, glue and math
//! records inside them carry the line each piece of text actually came from. So a source line maps to the typeset
//! lines (the hboxes sitting directly in a vbox: paragraph lines, display equations, table rows) that contain at least
//! one record from it. Neighbouring typeset lines are merged, so a wrapped source line comes out as one span.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::Path;

use serde::Serialize;

/// Part of one page that a source line produced, in PDF points from the page's top-left corner.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Span {
    pub line: u32,
    pub page: u32,
    /// Left edge of the typeset lines (where a margin marker goes).
    pub x: f32,
    pub top: f32,
    pub bottom: f32,
}

/// Typeset lines closer together than this (in points) merge into one span.
const MERGE_GAP: f64 = 6.0;

/// Reads and parses a `.synctex.gz`. None when it is missing or unreadable; the preview then just has no marker.
pub fn read(path: &Path) -> Option<Vec<Span>> {
    let file = std::fs::File::open(path).ok()?;
    let mut text = String::new();
    flate2::read::GzDecoder::new(file).read_to_string(&mut text).ok()?;
    Some(parse(&text))
}

/// `tag,line[,column]:x,y[:W,H,D]`, the body of every content record.
struct Rec {
    tag: u32,
    line: u32,
    x: i64,
    y: i64,
    h: i64,
    d: i64,
}

fn parse_rec(s: &str) -> Option<Rec> {
    let mut parts = s.split(':');
    let mut tl = parts.next()?.split(',');
    let tag = tl.next()?.parse().ok()?;
    let line = tl.next()?.parse().ok()?;
    let mut xy = parts.next()?.split(',');
    let x = xy.next()?.parse().ok()?;
    let y = xy.next()?.parse().ok()?;
    let whd: Vec<i64> = parts.next().map(|p| p.split(',').filter_map(|n| n.parse().ok()).collect()).unwrap_or_default();
    Some(Rec { tag, line, x, y, h: whd.get(1).copied().unwrap_or(0), d: whd.get(2).copied().unwrap_or(0) })
}

/// A typeset line: an hbox whose parent is a vbox (or the page).
struct LineBox {
    page: u32,
    x: i64,
    top: i64,
    bottom: i64,
    /// The vbox it sits in.
    vbox: Option<usize>,
}

/// The output routine builds each page (its outer boxes, header, footer, page number) while TeX is reading whatever
/// line the page broke at, and tags all of it with that line. The document's own lines only appear inside the body,
/// so a vbox that directly holds a box from any other line is the body or inside it.
struct VBox {
    parent: Option<usize>,
    body: bool,
}

enum Frame {
    V(usize),
    /// An hbox, and the typeset line it belongs to (itself, or the nearest such ancestor).
    H(Option<usize>),
}

pub fn parse(text: &str) -> Vec<Span> {
    let (mut tag, mut unit, mut mag, mut x_off, mut y_off) = (None::<u32>, 1.0_f64, 1000.0_f64, 0_i64, 0_i64);
    let mut in_content = false;
    let mut page = 0_u32;
    let mut stack: Vec<Frame> = Vec::new();
    let mut boxes: Vec<LineBox> = Vec::new();
    let mut hits: BTreeSet<(u32, usize)> = BTreeSet::new(); // (source line, line box)
    let mut vboxes: Vec<VBox> = Vec::new();
    // Per page: the (tag, line) the page was shipped out at, and whether any vbox on it turned out to be the body.
    let mut shipped: BTreeMap<u32, ((u32, u32), bool)> = BTreeMap::new();

    for l in text.lines() {
        // Input lines name a file's tag; pdflatex also writes them in the middle of the content.
        if let Some(rest) = l.strip_prefix("Input:") {
            if let Some((t, p)) = rest.split_once(':') {
                if tag.is_none() && Path::new(p).file_name().is_some_and(|n| n == "main.tex") {
                    tag = t.parse().ok();
                }
            }
            continue;
        }
        if !in_content {
            let num = |p: &str| l.strip_prefix(p).and_then(|v| v.trim().parse::<f64>().ok());
            if let Some(v) = num("Unit:") { unit = v; }
            if let Some(v) = num("Magnification:") { mag = v; }
            if let Some(v) = num("X Offset:") { x_off = v as i64; }
            if let Some(v) = num("Y Offset:") { y_off = v as i64; }
            in_content = l.starts_with("Content:");
            continue;
        }
        if l.starts_with("Postamble:") {
            break;
        }
        let Some(&kind) = l.as_bytes().first() else { continue };
        let rest = &l[1..];
        let parent_vbox = match stack.last() {
            Some(Frame::V(v)) => Some(*v),
            _ => None,
        };
        // Any box: the page's first one is tagged with the shipout line; later ones, straight in a vbox, may show
        // that vbox to be the body.
        if matches!(kind, b'[' | b'(' | b'h' | b'v') {
            if let Some(r) = parse_rec(rest) {
                let at = shipped.entry(page).or_insert(((r.tag, r.line), false));
                if let Some(v) = parent_vbox {
                    if (r.tag, r.line) != at.0 {
                        vboxes[v].body = true;
                        at.1 = true;
                    }
                }
            }
        }
        match kind {
            b'{' => {
                page = rest.trim().parse().unwrap_or(page + 1);
                stack.clear();
            }
            b'}' => stack.clear(),
            b'[' => {
                let parent = stack.iter().rev().find_map(|f| if let Frame::V(v) = f { Some(*v) } else { None });
                vboxes.push(VBox { parent, body: false });
                stack.push(Frame::V(vboxes.len() - 1));
            }
            b']' | b')' => { stack.pop(); }
            b'(' => {
                let frame = match stack.last() {
                    Some(Frame::H(line_box)) => Frame::H(*line_box),
                    _ => Frame::H(parse_rec(rest).filter(|r| r.h + r.d > 0).map(|r| {
                        boxes.push(LineBox { page, x: r.x, top: r.y - r.h, bottom: r.y + r.d, vbox: parent_vbox });
                        boxes.len() - 1
                    })),
                };
                stack.push(frame);
            }
            // Not rules (r): they carry the line being read when the page was shipped out, not their own, which
            // would mark every table row and align line on the page as coming from wherever the page broke.
            b'h' | b'v' | b'x' | b'k' | b'g' | b'$' => {
                let Some(r) = parse_rec(rest) else { continue };
                if Some(r.tag) != tag || r.line == 0 {
                    continue;
                }
                match stack.last() {
                    Some(Frame::H(Some(b))) => { hits.insert((r.line, *b)); }
                    // A box sitting straight in a vbox stands for itself.
                    Some(Frame::V(_)) | None if matches!(kind, b'h' | b'v') && r.h + r.d > 0 => {
                        boxes.push(LineBox { page, x: r.x, top: r.y - r.h, bottom: r.y + r.d, vbox: parent_vbox });
                        hits.insert((r.line, boxes.len() - 1));
                    }
                    _ => {}
                }
            }
            _ => {} // byte offsets (!), forms and anything newer
        }
    }

    // TeX scaled points to PDF points.
    let scale = unit * mag / 1000.0 / 65536.0 * 72.0 / 72.27;
    let mut grouped: BTreeMap<(u32, u32), Vec<(f64, f64, f64)>> = BTreeMap::new();
    let in_body = |mut v: Option<usize>| {
        while let Some(i) = v {
            if vboxes[i].body {
                return true;
            }
            v = vboxes[i].parent;
        }
        false
    };
    for (line, b) in hits {
        let b = &boxes[b];
        // The page's own furniture (a page number, a running head) on the line the page broke at. Only when the
        // body was found: a page that is all one paragraph ending on that line has nothing to tell them apart by.
        if let Some(&((t, l), found)) = shipped.get(&b.page) {
            if Some(t) == tag && l == line && found && !in_body(b.vbox) {
                continue;
            }
        }
        grouped.entry((line, b.page)).or_default().push((
            (b.x + x_off) as f64 * scale,
            (b.top + y_off) as f64 * scale,
            (b.bottom + y_off) as f64 * scale,
        ));
    }
    let mut spans = Vec::new();
    for ((line, page), mut parts) in grouped {
        parts.sort_by(|a, b| a.1.total_cmp(&b.1));
        let mut cur: Option<(f64, f64, f64)> = None;
        for (x, top, bottom) in parts {
            cur = match cur {
                Some((cx, ct, cb)) if top <= cb + MERGE_GAP => Some((cx.min(x), ct, cb.max(bottom))),
                Some((cx, ct, cb)) => {
                    spans.push(Span { line, page, x: cx as f32, top: ct as f32, bottom: cb as f32 });
                    Some((x, top, bottom))
                }
                None => Some((x, top, bottom)),
            };
        }
        if let Some((x, top, bottom)) = cur {
            spans.push(Span { line, page, x: x as f32, top: top as f32, bottom: bottom as f32 });
        }
    }
    spans
}

#[cfg(test)]
mod tests {
    use super::*;

    // Trimmed from tectonic's output for a short article: a paragraph on source lines 3-5 wrapped over three
    // typeset lines (each tagged with line 6, where the paragraph ended), then a table whose rows are lines 13-14, and
    // the page number, which the output routine built while reading line 16 (where the page was shipped out).
    const SAMPLE: &str = "SyncTeX Version:1
Input:1:/home/u/doc/main.tex
Input:2:
Output:pdf
Magnification:1000
Unit:1
X Offset:0
Y Offset:0
Content:
!239
{1
[1,16:4736287,46220575:26673152,41484288,0
[1,16:8799519,44254495:22609920,36044800,0
(1,6:8799519,8865055:22609920,462029,135003
h1,3:8799519,8865055:983040,0,0
k1,3:11514921,8865055:257802
k1,4:31409439,8865055:0
)
(1,6:8799519,9651487:22609920,454820,134348
k1,4:10699752,9651487:219890
k1,5:29547872,9651487:219891
)
(1,6:8799519,10437919:22609920,454820,134348
g1,5:10292429,10437919
k1,6:31409439,10437919:8372224
)
(1,16:8799519,18111704:22609920,950272,622592
(1,15:8799519,18111704:2264926,950272,622592
[1,15:8799519,18111704:2264926,950272,622592
(1,14:8799519,17711932:2264926,550500,235932
(1,13:8799519,17711932:1114113,550500,235932
g1,13:9192735,17711932
)
)
(1,15:8799519,18498364:2264926,550500,235932
(1,14:8799519,18498364:1114113,550500,235932
g1,14:9192735,18498364
)
)
]
)
)
]
(1,16:8799519,46220575:22609920,436470,0
k1,16:19940639,46220575:11141120
)
]
!5955
}1
Input:5:/home/u/doc/main.aux
Postamble:
Count:174
";

    fn lines(spans: &[Span], line: u32) -> Vec<(u32, i32, i32)> {
        spans.iter().filter(|s| s.line == line).map(|s| (s.page, s.top.round() as i32, s.bottom.round() as i32)).collect()
    }

    #[test]
    fn source_lines_map_to_the_typeset_lines_they_produced() {
        let spans = parse(SAMPLE);
        // Line 3 is only on the first typeset line; line 4 runs onto the second, so the two merge into one span.
        assert_eq!(lines(&spans, 3), vec![(1, 128, 137)]);
        assert_eq!(lines(&spans, 4), vec![(1, 128, 149)]);
        assert_eq!(lines(&spans, 5), vec![(1, 140, 161)]);
        // The paragraph's own tag (6) only counts where line 6 really has text: the last typeset line.
        assert_eq!(lines(&spans, 6), vec![(1, 152, 161)]);
        // Table rows, not the whole table.
        assert_eq!(lines(&spans, 13), vec![(1, 261, 273)]);
        assert_eq!(lines(&spans, 14), vec![(1, 273, 285)]);
        // Lines with no text of their own get nothing, and the page number is not line 16's.
        assert!(lines(&spans, 15).is_empty() && lines(&spans, 16).is_empty());
        // The left edge is the text block's, in points: 8799519sp.
        assert!((spans[0].x - 133.77).abs() < 0.01);
    }

    #[test]
    fn body_text_on_the_shipout_line_still_counts() {
        // The paragraph's last line now comes from line 16 too: it is marked, the page number still is not.
        let text = SAMPLE.replace("k1,6:31409439,10437919:8372224", "k1,16:31409439,10437919:8372224");
        assert_eq!(lines(&parse(&text), 16), vec![(1, 152, 161)]);
    }

    #[test]
    fn rules_do_not_count() {
        // Rules in table rows and align lines carry the line where the page broke (16 here), not their own.
        let text = SAMPLE.replace("g1,13:9192735,17711932", "r1,16:8799519,17711932:0,786432,235932");
        assert!(lines(&parse(&text), 16).is_empty());
    }

    #[test]
    fn other_files_and_garbage_are_ignored() {
        let text = SAMPLE.replace("Input:1:/home/u/doc/main.tex", "Input:1:/usr/share/article.cls");
        assert!(parse(&text).is_empty());
        assert!(parse("not synctex at all\n{x\n(1,2\n").is_empty());
    }

    #[test]
    fn pdflatex_relative_input_path_is_recognised() {
        let text = SAMPLE.replace("/home/u/doc/main.tex", "/home/u/doc/./main.tex");
        assert!(!parse(&text).is_empty());
    }
}

