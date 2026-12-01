//! Reading and changing single values in OBS's `.ini` files.
//!
//! The format (libobs `util/config-file.c`): `[Section]` lines, `Key=Value`
//! lines, `#` or `;` comments, and in values the escapes `\n`, `\r` and `\\`.
//! A file may start with a UTF-8 byte order mark.
//!
//! [`set`] changes one value and leaves every other line exactly as it was,
//! because some of these files belong to the person and not to us.

const BOM: char = '\u{feff}';

fn section_of(line: &str) -> Option<&str> {
    let line = line.trim();
    line.strip_prefix('[')?.strip_suffix(']')
}

fn key_value(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim_start();
    if trimmed.starts_with('#') || trimmed.starts_with(';') || trimmed.starts_with('[') {
        return None;
    }
    let (key, value) = trimmed.split_once('=')?;
    Some((key.trim(), value.trim_end_matches(['\r', '\n'])))
}

fn unescape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\n', "\\n").replace('\r', "\\r")
}

/// The value of `key` in `[section]`, if it is there.
pub fn get(text: &str, section: &str, key: &str) -> Option<String> {
    let mut inside = false;
    for line in text.trim_start_matches(BOM).lines() {
        if let Some(name) = section_of(line) {
            inside = name == section;
        } else if inside {
            if let Some((k, v)) = key_value(line) {
                if k == key {
                    return Some(unescape(v));
                }
            }
        }
    }
    None
}

pub fn get_bool(text: &str, section: &str, key: &str) -> Option<bool> {
    // libobs reads "true" or a non-zero number as true.
    get(text, section, key).map(|v| v.eq_ignore_ascii_case("true") || v.parse::<i64>().is_ok_and(|n| n != 0))
}

/// The text with `key` in `[section]` set to `value`. The section and the
/// key are added if missing.
pub fn set(text: &str, section: &str, key: &str, value: &str) -> String {
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let entry = format!("{key}={}", escape(value));
    let mut lines: Vec<String> = text.split_inclusive('\n').map(str::to_string).collect();

    let mut inside = false;
    let mut section_seen = false;
    // Where a new key goes: after the last non-blank line of the section.
    let mut insert_at = None;
    for (index, line) in lines.iter_mut().enumerate() {
        let bare = line.trim_start_matches(BOM);
        if let Some(name) = section_of(bare) {
            inside = name == section;
            if inside {
                section_seen = true;
                insert_at = Some(index + 1);
            }
        } else if inside {
            if let Some((k, _)) = key_value(bare) {
                if k == key {
                    let ending = if line.ends_with("\r\n") { "\r\n" } else if line.ends_with('\n') { "\n" } else { "" };
                    *line = format!("{entry}{ending}");
                    return lines.concat();
                }
            }
            if !bare.trim().is_empty() {
                insert_at = Some(index + 1);
            }
        }
    }

    if section_seen {
        let at = insert_at.unwrap_or(lines.len());
        // The line before must end in a newline for ours to start a new one.
        if at > 0 && !lines[at - 1].ends_with('\n') {
            lines[at - 1].push_str(newline);
        }
        lines.insert(at, format!("{entry}{newline}"));
        return lines.concat();
    }

    let mut out = lines.concat();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(newline);
    }
    if !out.trim_start_matches(BOM).is_empty() {
        out.push_str(newline);
    }
    out.push_str(&format!("[{section}]{newline}{entry}{newline}"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "[General]\nPre31Migrated=true\nLastVersion=553648131\n\n[Basic]\nProfile=My Stream\nProfileDir=My_Stream\nSceneCollection=Friday\n";

    #[test]
    fn reads_values_by_section() {
        assert_eq!(get(SAMPLE, "Basic", "Profile").as_deref(), Some("My Stream"));
        assert_eq!(get(SAMPLE, "General", "LastVersion").as_deref(), Some("553648131"));
        assert_eq!(get(SAMPLE, "General", "Profile"), None);
        assert_eq!(get(SAMPLE, "Missing", "Profile"), None);
        assert_eq!(get_bool(SAMPLE, "General", "Pre31Migrated"), Some(true));
        assert_eq!(get_bool(SAMPLE, "General", "FirstRun"), None);
    }

    #[test]
    fn reads_past_a_byte_order_mark_windows_line_ends_and_escapes() {
        let text = "\u{feff}[OBSWebSocket]\r\nServerPort=4460\r\nServerPassword=a\\\\b\r\n; note\r\n";
        assert_eq!(get(text, "OBSWebSocket", "ServerPort").as_deref(), Some("4460"));
        assert_eq!(get(text, "OBSWebSocket", "ServerPassword").as_deref(), Some("a\\b"));
    }

    #[test]
    fn changes_one_value_and_nothing_else() {
        let changed = set(SAMPLE, "Basic", "Profile", "Smash Clips");
        assert_eq!(changed, SAMPLE.replace("Profile=My Stream", "Profile=Smash Clips"));
    }

    #[test]
    fn adds_a_key_at_the_end_of_its_section() {
        let changed = set(SAMPLE, "General", "FirstRun", "true");
        assert_eq!(
            changed,
            "[General]\nPre31Migrated=true\nLastVersion=553648131\nFirstRun=true\n\n[Basic]\nProfile=My Stream\nProfileDir=My_Stream\nSceneCollection=Friday\n"
        );
        assert_eq!(get(&changed, "General", "FirstRun").as_deref(), Some("true"));
    }

    #[test]
    fn adds_a_section_to_a_file_or_to_nothing() {
        assert_eq!(set("", "General", "FirstRun", "true"), "[General]\nFirstRun=true\n");
        let changed = set(SAMPLE, "OBSWebSocket", "ServerEnabled", "true");
        assert!(changed.starts_with(SAMPLE));
        assert!(changed.ends_with("\n[OBSWebSocket]\nServerEnabled=true\n"));
        let no_final_newline = set("[A]\nx=1", "A", "y", "2");
        assert_eq!(no_final_newline, "[A]\nx=1\ny=2\n");
    }

    #[test]
    fn keeps_windows_line_ends() {
        let text = "[General]\r\nA=1\r\n";
        assert_eq!(set(text, "General", "A", "2"), "[General]\r\nA=2\r\n");
        assert_eq!(set(text, "General", "B", "3"), "[General]\r\nA=1\r\nB=3\r\n");
    }

    #[test]
    fn escapes_what_it_writes() {
        let text = set("", "S", "K", "a\\b\nc");
        assert_eq!(text, "[S]\nK=a\\\\b\\nc\n");
        assert_eq!(get(&text, "S", "K").as_deref(), Some("a\\b\nc"));
    }
}
