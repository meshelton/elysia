//! A string that must never be printed whole: the stream key and feed token.

use serde::Deserialize;
use std::fmt;

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Secret(value.into())
    }

    /// The real value. Only for handing to OBS or the site, never for logs.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

/// Shows the first four characters of a long secret, so two can be told
/// apart in a log, and nothing of a short one.
impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let shown: String = if self.0.chars().count() >= 16 { self.0.chars().take(4).collect() } else { String::new() };
        write!(f, "{shown}…")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self, f)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_is_never_printed_whole() {
        let long = Secret::new("abcdefghijklmnopqrstuvwxyz");
        assert_eq!(format!("{long}"), "abcd…");
        assert_eq!(format!("{long:?}"), "abcd…");
        let short = Secret::new("hunter2");
        assert_eq!(format!("{short}"), "…");
        assert_eq!(short.expose(), "hunter2");
    }
}
