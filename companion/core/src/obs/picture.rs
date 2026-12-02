//! Is OBS really getting the game's picture?
//!
//! Pointing a capture at a window does not mean OBS can draw it. Seen for
//! real (docs/DECISIONS.md, D46): on Linux, OBS's window capture
//! (`xcomposite_input`) turns the window into a texture through
//! `EGL_KHR_image_pixmap`, which Mesa's software renderer (all a machine
//! without a graphics card has, such as the Docker test's) does not offer;
//! whether every real driver does has not been checked. OBS then logs "Cannot create EGLImage" every two seconds,
//! the source has no size, and the feed is black with the right size, rate
//! and sound. Nothing in OBS's answers to our requests says so.
//!
//! So after a window is picked the companion looks: a source without a size
//! has no picture ([`Picture::None`]), and a small screenshot of the scene
//! says whether what is being sent is black. On Linux under X11, when the
//! window capture has no picture, the capture is swapped for OBS's screen
//! capture (`xshm_input`, plain copying, works everywhere) cut down to the
//! window's place on the screen; the functions for that are here too.
//!
//! Everything in this file is plain: bytes and text in, answers out.

use serde::Serialize;
use serde_json::Value;

/// What OBS has of the game right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Picture {
    /// OBS cannot draw the capture at all: the source has no size.
    None,
    /// There is a picture and every part of it is black.
    Black,
    /// There is a picture with something in it.
    Showing,
}

/// One look at the scene: what is there, and a number that changes when the
/// picture does, to tell a moving picture from a still one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Look {
    pub picture: Picture,
    /// The brightest pixel, 0 to 255.
    pub brightest: u8,
    pub print: u64,
}

/// The width and height asked of OBS for a look. Small: it is rendered and
/// sent every couple of seconds while live.
pub const LOOK_SIZE: (u32, u32) = (160, 90);

/// Pixels dimmer than this are black. Video black is 16 and encoders smear
/// it a little.
const BLACK_BELOW: u8 = 24;

fn le32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

/// Reads an uncompressed BMP (what OBS's `GetSourceScreenshot` makes for
/// `imageFormat: "bmp"`, 24 or 32 bits a pixel): the brightest pixel and a
/// fingerprint of the picture. `None` for anything else.
pub fn read_bmp(bytes: &[u8]) -> Option<(u8, u64)> {
    if bytes.get(..2)? != b"BM" {
        return None;
    }
    let start = le32(bytes, 10)? as usize;
    let width = le32(bytes, 18)? as i32;
    let height = (le32(bytes, 22)? as i32).unsigned_abs() as usize;
    let bits = u16::from_le_bytes(bytes.get(28..30)?.try_into().ok()?);
    let compression = le32(bytes, 30)?;
    // 0 is BI_RGB; 3 is BI_BITFIELDS, which Qt writes for 32-bit pictures
    // with the usual byte order.
    if width <= 0 || height == 0 || !(bits == 24 || bits == 32) || !(compression == 0 || compression == 3) {
        return None;
    }
    let (width, step) = (width as usize, bits as usize / 8);
    // Rows are padded to four bytes.
    let row = (width * step).div_ceil(4) * 4;
    let pixels = bytes.get(start..start + row * height)?;
    let mut brightest = 0u8;
    // FNV-1a over the top bits of each colour, so the noise an idle encoder
    // or scaler adds does not count as movement.
    let mut print = 0xcbf2_9ce4_8422_2325u64;
    for line in pixels.chunks_exact(row) {
        for pixel in line[..width * step].chunks_exact(step) {
            for colour in &pixel[..3] {
                brightest = brightest.max(*colour);
                print = (print ^ u64::from(colour >> 3)).wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
    }
    Some((brightest, print))
}

/// What a screenshot of the scene shows, given that the source has a size.
pub fn look_at(bmp: &[u8]) -> Option<Look> {
    let (brightest, print) = read_bmp(bmp)?;
    Some(Look { picture: if brightest < BLACK_BELOW { Picture::Black } else { Picture::Showing }, brightest, print })
}

/// The bytes of a `data:image/bmp;base64,…` address, as OBS answers.
pub fn data_uri_bytes(uri: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let (_, encoded) = uri.split_once("base64,")?;
    base64::engine::general_purpose::STANDARD.decode(encoded.trim()).ok()
}

/// A rectangle on the X screen, in pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

/// Where a window is, from what `xwininfo -id <id>` prints, and whether it
/// can be seen at all (a minimized window is "IsUnMapped"). The lines read:
///
/// ```text
///   Absolute upper-left X:  640
///   Absolute upper-left Y:  360
///   Width: 640
///   Height: 360
///   Map State: IsViewable
/// ```
///
/// The labels are not translated: xwininfo has no message catalogue.
pub fn parse_xwininfo(text: &str) -> Option<(Rect, bool)> {
    let number = |label: &str| text.lines().find_map(|line| line.trim().strip_prefix(label)).and_then(|rest| rest.trim().parse::<i64>().ok());
    let rect = Rect { x: number("Absolute upper-left X:")?, y: number("Absolute upper-left Y:")?, width: number("Width:")?, height: number("Height:")? };
    let viewable = text.lines().any(|line| line.trim() == "Map State: IsViewable");
    (rect.width > 0 && rect.height > 0).then_some((rect, viewable))
}

/// The screens OBS's screen capture offers, from the items of its `screen`
/// list. Each is named `<name> (<width>x<height> @ <x>,<y>)`
/// (`plugins/linux-capture/xshm-input.c`); the value is what the setting takes.
pub fn parse_screens(items: &[Value]) -> Vec<(Value, Rect)> {
    items
        .iter()
        .filter(|item| item["itemEnabled"].as_bool() != Some(false))
        .filter_map(|item| {
            let name = item["itemName"].as_str()?;
            let inside = name.rsplit_once('(')?.1.strip_suffix(')')?;
            let (size, place) = inside.split_once(" @ ")?;
            let (width, height) = size.split_once('x')?;
            let (x, y) = place.split_once(',')?;
            let rect = Rect { x: x.trim().parse().ok()?, y: y.trim().parse().ok()?, width: width.trim().parse().ok()?, height: height.trim().parse().ok()? };
            Some((item["itemValue"].clone(), rect))
        })
        .collect()
}

/// How much to cut from each side of a screen's picture to leave a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Crop {
    pub left: i64,
    pub top: i64,
    pub right: i64,
    pub bottom: i64,
}

/// The screen a window is on (the one that holds its middle) and the cut
/// that leaves the part of the window that is on it. `None` when the window
/// is on none of them, or less than a sliver of it is.
pub fn region_of(window: Rect, screens: &[(Value, Rect)]) -> Option<(Value, Crop)> {
    let (middle_x, middle_y) = (window.x + window.width / 2, window.y + window.height / 2);
    let (value, screen) = screens.iter().find(|(_, s)| middle_x >= s.x && middle_x < s.x + s.width && middle_y >= s.y && middle_y < s.y + s.height)?;
    let left = (window.x - screen.x).max(0);
    let top = (window.y - screen.y).max(0);
    let right = (screen.x + screen.width - (window.x + window.width)).max(0);
    let bottom = (screen.y + screen.height - (window.y + window.height)).max(0);
    let enough = screen.width - left - right >= 16 && screen.height - top - bottom >= 16;
    enough.then(|| (value.clone(), Crop { left, top, right, bottom }))
}

/// The X window id in a target OBS listed for `xcomposite_input`
/// (`id\r\nname\r\nclass`).
pub fn x_window_id(target: &Value) -> Option<u64> {
    target.as_str()?.split("\r\n").next()?.parse::<u64>().ok().filter(|id| *id != 0)
}

/// An uncompressed 24-bit BMP of one flat colour with a mark at `mark`, for
/// tests and the fake OBS: a picture that is black when `level` is 0 and
/// that changes when `mark` does.
pub fn test_bmp(width: u32, height: u32, level: u8, mark: u32) -> Vec<u8> {
    let row = (width as usize * 3).div_ceil(4) * 4;
    let mut bytes = vec![0u8; 54 + row * height as usize];
    bytes[..2].copy_from_slice(b"BM");
    let size = bytes.len() as u32;
    bytes[2..6].copy_from_slice(&size.to_le_bytes());
    bytes[10..14].copy_from_slice(&54u32.to_le_bytes());
    bytes[14..18].copy_from_slice(&40u32.to_le_bytes());
    bytes[18..22].copy_from_slice(&width.to_le_bytes());
    bytes[22..26].copy_from_slice(&height.to_le_bytes());
    bytes[26..28].copy_from_slice(&1u16.to_le_bytes());
    bytes[28..30].copy_from_slice(&24u16.to_le_bytes());
    for (index, pixel) in bytes[54..].chunks_exact_mut(3).enumerate() {
        let lit = level > 0 && index as u32 % (width * height).max(1) == mark % (width * height).max(1);
        pixel.fill(if lit { 255 } else { level });
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_black_picture_a_still_one_and_a_moving_one_are_told_apart() {
        let black = look_at(&test_bmp(160, 90, 0, 0)).unwrap();
        assert_eq!(black.picture, Picture::Black);
        // Video black with a little noise is still black.
        let mut dim = test_bmp(160, 90, 0, 0);
        dim[54..].fill(18);
        assert_eq!(look_at(&dim).unwrap().picture, Picture::Black);

        let first = look_at(&test_bmp(160, 90, 120, 7)).unwrap();
        let same = look_at(&test_bmp(160, 90, 120, 7)).unwrap();
        let moved = look_at(&test_bmp(160, 90, 120, 900)).unwrap();
        assert_eq!(first.picture, Picture::Showing);
        assert_eq!(first.print, same.print);
        assert_ne!(first.print, moved.print);
    }

    #[test]
    fn noise_below_the_top_bits_is_not_movement() {
        let mut a = test_bmp(16, 16, 120, 3);
        let b = a.clone();
        // 120 and 123 share their top five bits.
        a[54 + 30] = 123;
        assert_eq!(read_bmp(&a).unwrap().1, read_bmp(&b).unwrap().1);
    }

    #[test]
    fn rows_are_padded_and_32_bit_pictures_are_read() {
        // Width 5 at 24 bits: 15 bytes a row, padded to 16.
        assert_eq!(read_bmp(&test_bmp(5, 3, 200, 0)).unwrap().0, 255);
        let mut wide = vec![0u8; 54 + 4 * 2 * 2];
        wide[..2].copy_from_slice(b"BM");
        wide[10..14].copy_from_slice(&54u32.to_le_bytes());
        wide[18..22].copy_from_slice(&2u32.to_le_bytes());
        // A negative height is a picture stored top row first.
        wide[22..26].copy_from_slice(&(-2i32).to_le_bytes());
        wide[28..30].copy_from_slice(&32u16.to_le_bytes());
        wide[30..34].copy_from_slice(&3u32.to_le_bytes());
        // The fourth byte of a pixel is not a colour.
        wide[54..58].copy_from_slice(&[10, 90, 20, 255]);
        assert_eq!(read_bmp(&wide).unwrap().0, 90);
    }

    #[test]
    fn what_is_not_a_bmp_is_refused() {
        assert_eq!(read_bmp(b""), None);
        assert_eq!(read_bmp(b"\x89PNG\r\n\x1a\n0000000000000000000000000000000000000000000000"), None);
        // Cut short.
        let whole = test_bmp(16, 16, 50, 0);
        assert_eq!(read_bmp(&whole[..200]), None);
        assert_eq!(data_uri_bytes("not a data address"), None);
        assert_eq!(data_uri_bytes("data:image/bmp;base64,Qk0=").unwrap(), b"BM");
    }

    #[test]
    fn a_windows_place_is_read_from_xwininfo() {
        let text = "\nxwininfo: Window id: 0x400016 \"Test Game\"\n\n  Absolute upper-left X:  640\n  Absolute upper-left Y:  360\n  Relative upper-left X:  1\n  Relative upper-left Y:  20\n  Width: 640\n  Height: 360\n  Depth: 24\n  Map State: IsViewable\n";
        assert_eq!(parse_xwininfo(text), Some((Rect { x: 640, y: 360, width: 640, height: 360 }, true)));
        assert_eq!(parse_xwininfo(&text.replace("IsViewable", "IsUnMapped")).unwrap().1, false);
        assert_eq!(parse_xwininfo("xwininfo: error: No such window"), None);
    }

    #[test]
    fn the_screen_under_a_window_and_the_cut_that_leaves_it() {
        let items = vec![
            json!({ "itemName": "[Select a display to capture]", "itemValue": -1, "itemEnabled": false }),
            json!({ "itemName": "DP-1 (2560x1440 @ 0,0)", "itemValue": 0, "itemEnabled": true }),
            json!({ "itemName": "HDMI-1 (1920x1080 @ 2560,0)", "itemValue": 1, "itemEnabled": true }),
        ];
        let screens = parse_screens(&items);
        assert_eq!(screens.len(), 2);
        assert_eq!(screens[1], (json!(1), Rect { x: 2560, y: 0, width: 1920, height: 1080 }));

        // A window on the second screen.
        let window = Rect { x: 2560 + 100, y: 50, width: 1280, height: 720 };
        assert_eq!(region_of(window, &screens), Some((json!(1), Crop { left: 100, top: 50, right: 540, bottom: 310 })));
        // One that hangs off the left edge of the first keeps what is on it.
        let hanging = Rect { x: -200, y: 0, width: 1000, height: 500 };
        assert_eq!(region_of(hanging, &screens), Some((json!(0), Crop { left: 0, top: 0, right: 1760, bottom: 940 })));
        // One that is nowhere.
        assert_eq!(region_of(Rect { x: 9000, y: 9000, width: 100, height: 100 }, &screens), None);
    }

    #[test]
    fn the_window_id_is_the_first_line_of_what_obs_listed() {
        assert_eq!(x_window_id(&json!("4194329\r\nTest Game\r\nffplay")), Some(4194329));
        assert_eq!(x_window_id(&json!(crate::obs::capture::NO_WINDOW_YET)), None);
        assert_eq!(x_window_id(&json!(4711)), None);
    }
}
