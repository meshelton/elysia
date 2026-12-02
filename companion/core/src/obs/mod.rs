//! Everything about OBS: finding it, its settings files, starting it and
//! talking to it.
//!
//! Facts about OBS in these files were read from the OBS Studio 33.0.3 source
//! (github.com/obsproject/obs-studio, tag `33.0.3`), the obs-websocket source
//! and protocol document (github.com/obsproject/obs-websocket,
//! `docs/generated/protocol.md`), and OBS's knowledge base. Each one says
//! where it came from next to where it is used.

pub mod capture;
pub mod director;
pub mod files;
pub mod ini;
pub mod install;
pub mod picture;
pub mod ws;
pub mod wsconfig;

use std::fmt;

/// An OBS version, e.g. 33.0.3.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl Version {
    pub const fn new(major: u32, minor: u32, patch: u32) -> Self {
        Version { major, minor, patch }
    }

    /// The first `1.2` or `1.2.3` in a piece of text, such as
    /// `OBS Studio - 33.0.3 (linux)` or `33.0.3-1`.
    pub fn find_in(text: &str) -> Option<Version> {
        let bytes = text.as_bytes();
        let mut start = 0;
        while start < bytes.len() {
            if bytes[start].is_ascii_digit() && (start == 0 || !bytes[start - 1].is_ascii_digit() && bytes[start - 1] != b'.') {
                let end = (start..bytes.len()).find(|&i| !(bytes[i].is_ascii_digit() || bytes[i] == b'.')).unwrap_or(bytes.len());
                let parts: Vec<&str> = text[start..end].split('.').filter(|p| !p.is_empty()).collect();
                if parts.len() >= 2 {
                    let number = |i: usize| parts.get(i).and_then(|p| p.parse::<u32>().ok());
                    if let (Some(major), Some(minor)) = (number(0), number(1)) {
                        return Some(Version { major, minor, patch: number(2).unwrap_or(0) });
                    }
                }
                start = end;
            }
            start += 1;
        }
        None
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// WHIP output arrived in OBS 30.0, so nothing older can send to the room.
pub const OLDEST_OBS: Version = Version::new(30, 0, 0);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_versions_in_what_programs_print() {
        assert_eq!(Version::find_in("OBS Studio - 33.0.3 (linux)"), Some(Version::new(33, 0, 3)));
        assert_eq!(Version::find_in("33.0.3-1"), Some(Version::new(33, 0, 3)));
        assert_eq!(Version::find_in("    DisplayVersion    REG_SZ    30.2.3"), Some(Version::new(30, 2, 3)));
        assert_eq!(Version::find_in("        Version: 32.1"), Some(Version::new(32, 1, 0)));
        assert_eq!(Version::find_in("31.0.0-beta2"), Some(Version::new(31, 0, 0)));
        assert_eq!(Version::find_in("no numbers here 7"), None);
        assert!(Version::new(30, 2, 0) > Version::new(30, 1, 2));
        assert!(Version::new(29, 1, 3) < OLDEST_OBS);
    }
}
