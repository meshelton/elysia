//! The sites this person has approved.
//!
//! A link names its own site, so the first link for a site is only followed
//! after the person has seen the site's host and said yes. The answer is kept
//! in `approved-sites.json` in the companion's own settings folder.

use crate::link::Site;
use crate::system::{Os, System};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    sites: Vec<String>,
}

pub struct Approvals {
    file: PathBuf,
}

impl Approvals {
    pub fn in_dir(dir: &Path) -> Self {
        Approvals { file: dir.join("approved-sites.json") }
    }

    pub fn is_approved(&self, site: &Site) -> bool {
        self.load().sites.iter().any(|origin| origin == site.origin())
    }

    pub fn approve(&self, site: &Site) -> io::Result<()> {
        let mut stored = self.load();
        if !stored.sites.iter().any(|origin| origin == site.origin()) {
            stored.sites.push(site.origin().to_string());
        }
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&self.file, serde_json::to_string_pretty(&stored).map_err(io::Error::other)?)
    }

    /// A missing or broken file means nothing is approved: the person is
    /// asked again, which is the safe way to be wrong.
    fn load(&self) -> Stored {
        fs::read_to_string(&self.file).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }
}

/// Where the companion keeps its own settings. `SMASHCLIPS_COMPANION_DIR`
/// overrides it, for tests and for running two side by side.
pub fn companion_dir(sys: &dyn System) -> PathBuf {
    if let Some(dir) = sys.env("SMASHCLIPS_COMPANION_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = || PathBuf::from(sys.env("HOME").unwrap_or_else(|| ".".into()));
    match sys.os() {
        Os::Windows => PathBuf::from(sys.env("APPDATA").unwrap_or_else(|| ".".into())).join("Smash Clips Companion"),
        Os::MacOs => home().join("Library/Application Support/Smash Clips Companion"),
        Os::Linux => match sys.env("XDG_CONFIG_HOME").filter(|d| !d.is_empty()) {
            Some(dir) => PathBuf::from(dir).join("smashclips-companion"),
            None => home().join(".config/smashclips-companion"),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::fake::FakeSystem;
    use crate::testkit::temp_dir;

    #[test]
    fn remembers_a_site_once_approved() {
        let dir = temp_dir("approvals");
        let approvals = Approvals::in_dir(&dir);
        let site = Site::parse("https://clips.example.com").unwrap();
        let other = Site::parse("https://evil.example.com").unwrap();
        assert!(!approvals.is_approved(&site));
        approvals.approve(&site).unwrap();
        approvals.approve(&site).unwrap();
        assert!(Approvals::in_dir(&dir).is_approved(&site));
        assert!(!approvals.is_approved(&other));
        // The same host on another port or scheme is another site.
        assert!(!approvals.is_approved(&Site::parse("https://clips.example.com:8443").unwrap()));
    }

    #[test]
    fn a_broken_file_approves_nothing() {
        let dir = temp_dir("approvals-broken");
        fs::write(dir.join("approved-sites.json"), "{ not json").unwrap();
        let approvals = Approvals::in_dir(&dir);
        let site = Site::parse("https://clips.example.com").unwrap();
        assert!(!approvals.is_approved(&site));
        approvals.approve(&site).unwrap();
        assert!(approvals.is_approved(&site));
    }

    #[test]
    fn the_settings_folder_per_system() {
        let linux = FakeSystem::new(Os::Linux).with_env("HOME", "/home/sam");
        assert_eq!(companion_dir(&linux), PathBuf::from("/home/sam/.config/smashclips-companion"));
        let mac = FakeSystem::new(Os::MacOs).with_env("HOME", "/Users/sam");
        assert_eq!(companion_dir(&mac), PathBuf::from("/Users/sam/Library/Application Support/Smash Clips Companion"));
        let windows = FakeSystem::new(Os::Windows).with_env("APPDATA", "C:\\Users\\sam\\AppData\\Roaming");
        assert!(companion_dir(&windows).to_string_lossy().starts_with("C:\\Users\\sam\\AppData\\Roaming"));
        let moved = FakeSystem::new(Os::Linux).with_env("SMASHCLIPS_COMPANION_DIR", "/tmp/x");
        assert_eq!(companion_dir(&moved), PathBuf::from("/tmp/x"));
    }
}
