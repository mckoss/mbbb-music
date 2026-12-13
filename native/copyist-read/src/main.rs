//! `copyist-read PART.pdf OUT.musicxml`: read an engraved PDF part from its vectors with the
//! copyist reader (our fork, pinned in Cargo.toml) (review mode, so it is never refused for its unread bars), write the
//! reading's MusicXML to OUT.musicxml, and print one line of JSON to stdout.
//!
//! Exit codes:
//! - 0: read; stdout `{"ok":true,"snapshot":...,"systems":n,"bars":n,"notes":n,"questions":n,
//!   "latent":n,"unread":n,"questionKinds":{kind:count},"questionBars":[bar],"notices":[text]}`
//! - 3: refused (no staff lines, an unknown music font, not a PDF...); stdout `{"ok":false,"why":...}`
//! - 2: usage or file error; a message on stderr, nothing on stdout.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::process::exit;

/// The fork commit Cargo.toml pins (short form); keep in step with `COPYIST_SNAPSHOT` in
/// `src/omr/copyist.js`.
const SNAPSHOT: &str = "671bb2d";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [pdf, out] = args.as_slice() else {
        eprintln!("usage: copyist-read PART.pdf OUT.musicxml");
        exit(2);
    };
    let bytes = match std::fs::read(pdf) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("copyist-read: cannot read {pdf}: {e}");
            exit(2);
        }
    };
    let review = match fm_vector::read_pdf_review(&bytes) {
        Ok(r) => r,
        Err(refusal) => {
            println!("{{\"ok\":false,\"why\":{}}}", json_str(&refusal.why));
            exit(3);
        }
    };
    let reading = &review.reading;
    if let Err(e) = std::fs::write(out, &reading.musicxml) {
        eprintln!("copyist-read: cannot write {out}: {e}");
        exit(2);
    }

    let mut kinds: BTreeMap<&str, usize> = BTreeMap::new();
    for q in &review.questions {
        *kinds.entry(q.kind.as_str()).or_default() += 1;
    }
    let mut s = String::new();
    let _ = write!(
        s,
        "{{\"ok\":true,\"snapshot\":{},\"systems\":{},\"bars\":{},\"notes\":{},\"questions\":{},\"latent\":{},\"unread\":{},\"questionKinds\":{{",
        json_str(SNAPSHOT),
        reading.systems,
        reading.bars,
        reading.notes,
        review.questions.len(),
        review.latent.len(),
        reading.unread.len(),
    );
    let kinds: Vec<String> = kinds
        .iter()
        .map(|(k, n)| format!("{}:{n}", json_str(k)))
        .collect();
    s.push_str(&kinds.join(","));
    s.push_str("},\"questionBars\":");
    s.push_str(&json_array(review.questions.iter().map(|q| q.bar.as_str())));
    s.push_str(",\"notices\":");
    s.push_str(&json_array(reading.notices.iter().map(String::as_str)));
    s.push('}');
    println!("{s}");
}

/// A JSON array of strings.
fn json_array<'a>(items: impl Iterator<Item = &'a str>) -> String {
    let items: Vec<String> = items.map(json_str).collect();
    format!("[{}]", items.join(","))
}

/// A JSON string literal (RFC 8259): quote, backslash and control characters escaped; all other
/// characters, non-ASCII included, written as they are (stdout is UTF-8).
fn json_str(text: &str) -> String {
    let mut s = String::with_capacity(text.len() + 2);
    s.push('"');
    for c in text.chars() {
        match c {
            '"' => s.push_str("\\\""),
            '\\' => s.push_str("\\\\"),
            '\n' => s.push_str("\\n"),
            '\r' => s.push_str("\\r"),
            '\t' => s.push_str("\\t"),
            '\u{8}' => s.push_str("\\b"),
            '\u{c}' => s.push_str("\\f"),
            // the other control characters, and U+2028/U+2029 (valid JSON, but not valid in
            // a JavaScript source line)
            c if (c as u32) < 0x20 || c == '\u{2028}' || c == '\u{2029}' => {
                let _ = write!(s, "\\u{:04x}", c as u32);
            }
            c => s.push(c),
        }
    }
    s.push('"');
    s
}

#[cfg(test)]
mod tests {
    use super::json_str;

    #[test]
    fn escapes() {
        assert_eq!(json_str("a\"b\\c"), r#""a\"b\\c""#);
        assert_eq!(json_str("x\ny\u{1}"), r#""x\ny\u0001""#);
        assert_eq!(json_str("♭ é"), "\"♭ é\"");
    }
}
