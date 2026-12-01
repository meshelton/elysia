//! The three calls the companion makes to the site. Shapes and statuses are
//! from `packages/core/src/companion.ts`:
//!
//! - `POST <site>/api/companion/feeds` with `{ "code": "…" }` answers a
//!   `CompanionFeed`. No cookie; the code is the proof.
//! - `GET <site>/api/companion/feed` with `Authorization: Bearer <feedToken>`
//!   answers `{ "state": "live" | "ended" }`.
//! - `DELETE <site>/api/companion/feed` with the same header ends the feed.
//!
//! Errors are statuses: 401 for a code or token that is wrong, used or out of
//! date, 503 while the media server is off.

use crate::link::Site;
use crate::secret::Secret;
use serde::Deserialize;
use std::fmt;
use std::time::Duration;

/// `CompanionFeed`: everything needed to put one feed on air.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionFeed {
    pub label: String,
    pub owner_name: String,
    /// OBS's WHIP "Server" setting.
    pub whip_url: String,
    /// OBS's WHIP "Bearer Token" setting.
    pub stream_key: Secret,
    /// For the status and stop calls.
    pub feed_token: Secret,
    pub video_bitrate_kbps: f64,
    pub fps: f64,
}

/// `CompanionFeedStatus.state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedState {
    Live,
    Ended,
}

#[derive(Deserialize)]
struct FeedStatus {
    state: FeedState,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SiteError {
    /// 401: the code or token is wrong, used or out of date.
    Refused,
    /// 503: the media server is off.
    MediaOff,
    /// Any other status.
    Status(u16),
    /// The site could not be reached, or its answer made no sense.
    Unreachable(String),
}

impl fmt::Display for SiteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SiteError::Refused => f.write_str("The site did not accept the link. Links work once, for a few minutes: press the button on the room page again."),
            SiteError::MediaOff => f.write_str("The room is not running right now, so there is nowhere to send the game."),
            SiteError::Status(code) => write!(f, "The site answered with an error ({code})."),
            SiteError::Unreachable(why) => write!(f, "The site could not be reached: {why}"),
        }
    }
}

impl std::error::Error for SiteError {}

pub struct SiteClient {
    site: Site,
    agent: ureq::Agent,
}

impl SiteClient {
    pub fn new(site: Site) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            // A redirect could carry the code or token to another server.
            .max_redirects(0)
            // Statuses are part of the contract, so read them ourselves.
            .http_status_as_error(false)
            .user_agent("smashclips-companion")
            .build()
            .into();
        SiteClient { site, agent }
    }

    pub fn site(&self) -> &Site {
        &self.site
    }

    /// Trades the link's code in for the feed.
    pub fn claim(&self, code: &str) -> Result<CompanionFeed, SiteError> {
        let response = self
            .agent
            .post(self.site.url("/api/companion/feeds"))
            .send_json(serde_json::json!({ "code": code }))
            .map_err(unreachable)?;
        let mut response = check(response)?;
        let feed: CompanionFeed = response.body_mut().read_json().map_err(unreachable)?;
        check_feed(&feed)?;
        Ok(feed)
    }

    /// Whether the night this feed belongs to is still on.
    pub fn status(&self, token: &Secret) -> Result<FeedState, SiteError> {
        let response = self
            .agent
            .get(self.site.url("/api/companion/feed"))
            .header("Authorization", bearer(token))
            .call()
            .map_err(unreachable)?;
        let mut response = check(response)?;
        let status: FeedStatus = response.body_mut().read_json().map_err(unreachable)?;
        Ok(status.state)
    }

    /// Tells the site the person stopped the feed.
    pub fn end(&self, token: &Secret) -> Result<(), SiteError> {
        let response = self
            .agent
            .delete(self.site.url("/api/companion/feed"))
            .header("Authorization", bearer(token))
            .call()
            .map_err(unreachable)?;
        check(response).map(|_| ())
    }
}

fn bearer(token: &Secret) -> String {
    format!("Bearer {}", token.expose())
}

fn unreachable(error: ureq::Error) -> SiteError {
    SiteError::Unreachable(error.to_string())
}

fn check<B>(response: ureq::http::Response<B>) -> Result<ureq::http::Response<B>, SiteError> {
    match response.status().as_u16() {
        200..=299 => Ok(response),
        401 => Err(SiteError::Refused),
        503 => Err(SiteError::MediaOff),
        other => Err(SiteError::Status(other)),
    }
}

/// The answer is from a site the person approved, but it ends up in OBS's
/// settings, so it is still checked for sense.
fn check_feed(feed: &CompanionFeed) -> Result<(), SiteError> {
    let bad = |what: &str| Err(SiteError::Unreachable(format!("the site's answer has a bad {what}")));
    match url::Url::parse(&feed.whip_url) {
        Ok(url) if matches!(url.scheme(), "https" | "http") && url.host_str().is_some() => {}
        _ => return bad("media address"),
    }
    if !(feed.video_bitrate_kbps.is_finite() && (100.0..=100_000.0).contains(&feed.video_bitrate_kbps)) {
        return bad("bitrate");
    }
    if !(feed.fps.is_finite() && (1.0..=240.0).contains(&feed.fps)) {
        return bad("frame rate");
    }
    if feed.stream_key.expose().is_empty() || feed.feed_token.expose().is_empty() {
        return bad("key");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::FakeSite;

    #[test]
    fn claims_a_feed_and_then_asks_about_it_and_ends_it() {
        let fake = FakeSite::start();
        let client = SiteClient::new(fake.site());
        let feed = client.claim(&fake.code()).unwrap();
        assert_eq!(feed.label, "Factorio");
        assert_eq!(feed.owner_name, "Sam");
        assert_eq!(feed.video_bitrate_kbps, 8000.0);
        assert_eq!(feed.fps, 60.0);
        assert!(feed.whip_url.ends_with("/w"));

        assert_eq!(client.status(&feed.feed_token), Ok(FeedState::Live));
        fake.end_the_night();
        assert_eq!(client.status(&feed.feed_token), Ok(FeedState::Ended));

        client.end(&feed.feed_token).unwrap();
        assert_eq!(fake.state().deletes, 1);
        // The token is no good once the feed is ended.
        assert_eq!(client.status(&feed.feed_token), Err(SiteError::Refused));
    }

    #[test]
    fn a_code_works_once() {
        let fake = FakeSite::start();
        let client = SiteClient::new(fake.site());
        client.claim(&fake.code()).unwrap();
        assert_eq!(client.claim(&fake.code()).unwrap_err(), SiteError::Refused);
        assert_eq!(client.claim("wrong").unwrap_err(), SiteError::Refused);
    }

    #[test]
    fn reports_the_media_server_being_off() {
        let fake = FakeSite::start();
        fake.set_media_off(true);
        let client = SiteClient::new(fake.site());
        assert_eq!(client.claim(&fake.code()).unwrap_err(), SiteError::MediaOff);
    }

    #[test]
    fn a_wrong_token_is_refused() {
        let fake = FakeSite::start();
        let client = SiteClient::new(fake.site());
        client.claim(&fake.code()).unwrap();
        assert_eq!(client.status(&Secret::new("nope")), Err(SiteError::Refused));
        assert_eq!(client.end(&Secret::new("nope")), Err(SiteError::Refused));
    }

    #[test]
    fn an_unreachable_site_is_an_error_not_a_crash() {
        // A port nothing listens on.
        let site = Site::parse("http://127.0.0.1:9").unwrap();
        let error = SiteClient::new(site).claim("x").unwrap_err();
        assert!(matches!(error, SiteError::Unreachable(_)));
    }

    #[test]
    fn refuses_an_answer_that_would_put_nonsense_into_obs() {
        let fake = FakeSite::start();
        fake.set_whip_url("file:///etc/passwd");
        let client = SiteClient::new(fake.site());
        assert!(matches!(client.claim(&fake.code()), Err(SiteError::Unreachable(_))));
    }
}
