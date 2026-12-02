// Prints which H.264 profiles this machine's Chromium can send and receive.
// The relay only carries H.264, so this decides what a browser can watch.
//   node scripts/browser-codecs.mjs
import { chromium } from "playwright-core";

const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
const page = await browser.newPage();
await page.goto("about:blank");
const h264 = (side) =>
  page.evaluate((s) => (s === "send" ? RTCRtpSender : RTCRtpReceiver).getCapabilities("video").codecs.filter((c) => /264/.test(c.mimeType)).map((c) => c.sdpFmtpLine), side);
console.log(await page.evaluate(() => navigator.userAgent));
console.log("can send:", await h264("send"));
console.log("can receive:", await h264("receive"));
await browser.close();
