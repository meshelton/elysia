//! Detectors by module id.

use crate::detector::{Detector, DetectorError};
use crate::test_pattern;
use serde_json::Value;
use std::collections::BTreeMap;

/// Makes one detector instance for one feed from the module's options (a JSON
/// object, opaque to this library).
pub type Factory = fn(options: &Value) -> Result<Box<dyn Detector>, DetectorError>;

pub struct Registry {
    factories: BTreeMap<&'static str, Factory>,
}

impl Registry {
    pub fn empty() -> Registry {
        Registry { factories: BTreeMap::new() }
    }

    /// Every detector built into this library. A game module with a detector
    /// adds one line here.
    pub fn builtin() -> Registry {
        let mut registry = Registry::empty();
        registry.register(test_pattern::MODULE_ID, test_pattern::create);
        registry
    }

    pub fn register(&mut self, module_id: &'static str, factory: Factory) {
        self.factories.insert(module_id, factory);
    }

    pub fn module_ids(&self) -> Vec<&'static str> {
        self.factories.keys().copied().collect()
    }

    pub fn create(&self, module_id: &str, options: &Value) -> Result<Box<dyn Detector>, DetectorError> {
        let factory = self.factories.get(module_id).ok_or_else(|| {
            DetectorError::new(format!(
                "no detector is registered for module \"{}\" (registered: {})",
                module_id,
                self.module_ids().join(", ")
            ))
        })?;
        if !options.is_object() {
            return Err(DetectorError::new("detector options must be a JSON object"));
        }
        factory(options)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lists_and_creates_the_builtin_detectors() {
        let registry = Registry::builtin();
        assert_eq!(registry.module_ids(), vec!["test-pattern"]);
        assert!(registry.create("test-pattern", &json!({})).is_ok());
    }

    #[test]
    fn names_the_registered_modules_when_one_is_missing() {
        let error = Registry::builtin().create("smash", &json!({})).err().unwrap();
        assert_eq!(
            error.0,
            "no detector is registered for module \"smash\" (registered: test-pattern)"
        );
    }

    #[test]
    fn options_must_be_an_object() {
        let error = Registry::builtin().create("test-pattern", &json!([])).err().unwrap();
        assert_eq!(error.0, "detector options must be a JSON object");
    }
}
