//! A very small command-line reader: `--key value` pairs, bare `--flags`,
//! and positional words.

use std::collections::HashMap;

pub struct Args {
    pub positional: Vec<String>,
    options: HashMap<String, String>,
}

impl Args {
    /// `flags` are the options that take no value.
    pub fn parse(words: impl Iterator<Item = String>, flags: &[&str]) -> Result<Args, String> {
        let mut positional = Vec::new();
        let mut options = HashMap::new();
        let mut words = words.peekable();
        while let Some(word) = words.next() {
            match word.strip_prefix("--") {
                Some(key) if flags.contains(&key) => {
                    options.insert(key.to_string(), "true".to_string());
                }
                Some(key) => {
                    let value = words.next().ok_or_else(|| format!("--{key} needs a value"))?;
                    options.insert(key.to_string(), value);
                }
                None => positional.push(word),
            }
        }
        Ok(Args { positional, options })
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.options.get(key).map(|s| s.as_str())
    }

    pub fn flag(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }

    pub fn number<T: std::str::FromStr>(&self, key: &str) -> Result<Option<T>, String> {
        match self.get(key) {
            None => Ok(None),
            Some(v) => v.parse().map(Some).map_err(|_| format!("--{key}: '{v}' is not a number")),
        }
    }

    /// A comma-separated list of numbers.
    pub fn numbers(&self, key: &str) -> Result<Vec<f64>, String> {
        match self.get(key) {
            None => Ok(Vec::new()),
            Some(v) => v
                .split(',')
                .map(|s| s.trim().parse().map_err(|_| format!("--{key}: '{s}' is not a number")))
                .collect(),
        }
    }

    /// Complain about options nobody asked for (catches typos).
    pub fn only(&self, known: &[&str]) -> Result<(), String> {
        for key in self.options.keys() {
            if !known.contains(&key.as_str()) {
                return Err(format!("unknown option --{key}"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_flags_and_positionals() {
        let words = ["rec.mp4", "--from", "10", "--no-sound", "--at", "1,2.5"].map(String::from);
        let a = Args::parse(words.into_iter(), &["no-sound"]).unwrap();
        assert_eq!(a.positional, vec!["rec.mp4"]);
        assert_eq!(a.number::<f64>("from").unwrap(), Some(10.0));
        assert!(a.flag("no-sound"));
        assert_eq!(a.numbers("at").unwrap(), vec![1.0, 2.5]);
        assert!(a.only(&["from"]).is_err());
    }
}
