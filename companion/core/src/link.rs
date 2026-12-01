//! Reading a `smashclips://feed?site=<origin>&code=<code>` link.
//!
//! The format is `companionLink` and `parseCompanionLink` in
//! `packages/core/src/companion.ts`. This reader is stricter in one way: the
//! link names the site, so a hostile link could point the companion at
//! someone else's server. Only https sites are accepted, except plain http
//! for `localhost` and `127.0.0.1`, which is what development uses.

use std::fmt;
use url::Url;

pub const SCHEME: &str = "smashclips";

/// A site's origin, e.g. `https://clips.example.com`. No path, no credentials.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Site {
    origin: String,
    host: String,
}

impl Site {
    /// Accepts exactly an origin: `scheme://host[:port]` and nothing after it.
    pub fn parse(text: &str) -> Result<Site, LinkError> {
        let url = Url::parse(text).map_err(|_| LinkError::BadSite)?;
        let host = url.host_str().ok_or(LinkError::BadSite)?.to_string();
        match url.scheme() {
            "https" => {}
            "http" if host == "localhost" || host == "127.0.0.1" => {}
            "http" => return Err(LinkError::NotSecure),
            _ => return Err(LinkError::BadSite),
        }
        // The same test as the contract's `origin.origin !== site`: it throws
        // out paths, queries, user names and passwords in one go.
        if url.origin().ascii_serialization() != text {
            return Err(LinkError::BadSite);
        }
        let host = match url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host,
        };
        Ok(Site { origin: text.to_string(), host })
    }

    /// The origin, with no trailing slash.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// What to show the person when asking "do you trust this site?".
    pub fn host(&self) -> &str {
        &self.host
    }

    /// The address of one of the site's API routes.
    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.origin, path)
    }
}

/// What a link carries. The code is good once, for a few minutes.
#[derive(Clone, PartialEq, Eq)]
pub struct FeedLink {
    pub site: Site,
    pub code: String,
}

impl fmt::Debug for FeedLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The code is a one-time password; keep it out of logs.
        write!(f, "FeedLink {{ site: {}, code: … }}", self.site.origin())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum LinkError {
    /// Not a `smashclips://feed` link at all.
    NotOurs,
    /// The site or the code is missing.
    Incomplete,
    /// The site is not a plain web origin.
    BadSite,
    /// The site is plain http and not this machine.
    NotSecure,
}

impl fmt::Display for LinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            LinkError::NotOurs => "This is not a Smash Clips link.",
            LinkError::Incomplete => "The link is missing its site or its code. Press the button on the room page again.",
            LinkError::BadSite => "The link names a site in a form that is not allowed.",
            LinkError::NotSecure => "The link names a site that is not secure (https). It was not opened.",
        })
    }
}

impl std::error::Error for LinkError {}

pub fn parse_link(link: &str) -> Result<FeedLink, LinkError> {
    let url = Url::parse(link.trim()).map_err(|_| LinkError::NotOurs)?;
    if url.scheme() != SCHEME || url.host_str() != Some("feed") {
        return Err(LinkError::NotOurs);
    }
    // Some systems hand the link over as `smashclips://feed/?…`.
    if !matches!(url.path(), "" | "/") {
        return Err(LinkError::NotOurs);
    }
    let find = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    let site = find("site").filter(|s| !s.is_empty()).ok_or(LinkError::Incomplete)?;
    let code = find("code").filter(|s| !s.is_empty()).ok_or(LinkError::Incomplete)?;
    // The contract's claim request allows codes up to 2048 characters.
    if code.len() > 2048 {
        return Err(LinkError::Incomplete);
    }
    Ok(FeedLink { site: Site::parse(&site)?, code })
}

/// True for anything that looks like one of our links: used to pick the link
/// out of a program's arguments.
pub fn looks_like_link(text: &str) -> bool {
    text.starts_with("smashclips://")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_link_the_room_page_makes() {
        // What companionLink("https://clips.example.com", "a b/c") produces.
        let link = parse_link("smashclips://feed?site=https%3A%2F%2Fclips.example.com&code=a%20b%2Fc").unwrap();
        assert_eq!(link.site.origin(), "https://clips.example.com");
        assert_eq!(link.site.host(), "clips.example.com");
        assert_eq!(link.code, "a b/c");
        assert_eq!(link.site.url("/api/companion/feeds"), "https://clips.example.com/api/companion/feeds");
    }

    #[test]
    fn accepts_a_slash_before_the_question_mark() {
        let link = parse_link("smashclips://feed/?site=https%3A%2F%2Fclips.example.com&code=x").unwrap();
        assert_eq!(link.code, "x");
    }

    #[test]
    fn allows_http_only_for_this_machine() {
        assert!(parse_link("smashclips://feed?site=http%3A%2F%2Flocalhost%3A5173&code=x").is_ok());
        let local = parse_link("smashclips://feed?site=http%3A%2F%2F127.0.0.1%3A3000&code=x").unwrap();
        assert_eq!(local.site.host(), "127.0.0.1:3000");
        assert_eq!(parse_link("smashclips://feed?site=http%3A%2F%2Fclips.example.com&code=x"), Err(LinkError::NotSecure));
        assert_eq!(parse_link("smashclips://feed?site=http%3A%2F%2Flocalhost.evil.com&code=x"), Err(LinkError::NotSecure));
    }

    #[test]
    fn refuses_sites_that_are_more_than_an_origin() {
        for site in [
            "https://clips.example.com/",
            "https://clips.example.com/path",
            "https://user:pw@clips.example.com",
            "https://clips.example.com?x=1",
            "HTTPS://clips.example.com",
            "ftp://clips.example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "clips.example.com",
        ] {
            let link = format!("smashclips://feed?site={}&code=x", urlencode(site));
            assert!(matches!(parse_link(&link), Err(LinkError::BadSite | LinkError::NotSecure)), "{site} was accepted");
        }
    }

    #[test]
    fn refuses_links_that_are_not_ours_or_not_whole() {
        assert_eq!(parse_link("https://clips.example.com"), Err(LinkError::NotOurs));
        assert_eq!(parse_link("smashclips://other?site=https%3A%2F%2Fa.example&code=x"), Err(LinkError::NotOurs));
        assert_eq!(parse_link("smashclips://feed/extra?site=https%3A%2F%2Fa.example&code=x"), Err(LinkError::NotOurs));
        assert_eq!(parse_link("smashclips://feed?site=https%3A%2F%2Fa.example"), Err(LinkError::Incomplete));
        assert_eq!(parse_link("smashclips://feed?code=x"), Err(LinkError::Incomplete));
        assert_eq!(parse_link("not a link"), Err(LinkError::NotOurs));
    }

    #[test]
    fn the_code_stays_out_of_debug_output() {
        let link = parse_link("smashclips://feed?site=https%3A%2F%2Fa.example&code=sekrit-code").unwrap();
        assert!(!format!("{link:?}").contains("sekrit"));
    }

    fn urlencode(text: &str) -> String {
        url::form_urlencoded::byte_serialize(text.as_bytes()).collect()
    }
}
