import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isLocalHost,
  isLocalAddress,
  isAllowlistedEndpoint,
  sanitizeExceptions,
  evaluateMediaEndpoint,
  networkStatus,
} from "../core/network-policy.mjs";

test("local host detection covers IPv4, IPv6 and mapped forms", () => {
  for (const h of ["127.0.0.1", "127.2.3.4", "::1", "[::1]", "localhost", "foo.localhost", "192.168.1.5", "10.0.0.2", "172.20.0.1", "fe80::1", "fd00::1", "::ffff:127.0.0.1"]) {
    assert.equal(isLocalHost(h), true, h);
  }
  for (const h of ["8.8.8.8", "cdn.example.com", "172.32.0.1", "2001:db8::1"]) {
    assert.equal(isLocalHost(h), false, h);
  }
  assert.equal(isLocalAddress("http://[::1]:10810/x.mp4"), true);
  assert.equal(isLocalAddress("https://cdn.example.com:8443/x.mp4"), false);
});

test("local non-media service is rejected even when its path has a media extension", () => {
  const r = evaluateMediaEndpoint("http://127.0.0.1:1080/api/video.mp4", {
    contentType: "application/json",
    hasMediaExtension: true,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.local, true);
});

test("local real media is allowed on any port (port alone is not a veto)", () => {
  assert.equal(
    evaluateMediaEndpoint("http://127.0.0.1:8333/direct/sample.mp4", {
      contentType: "video/mp4",
      hasMediaExtension: true,
    }).allowed,
    true
  );
  assert.equal(
    evaluateMediaEndpoint("http://[::1]:9999/hls/master.m3u8", {
      contentType: "application/vnd.apple.mpegurl",
      hasMediaExtension: true,
    }).allowed,
    true
  );
  assert.equal(
    evaluateMediaEndpoint("https://cdn.example.com:8443/video.mp4", {
      contentType: "video/mp4",
      hasMediaExtension: true,
    }).allowed,
    true
  );
});

test("local host without media evidence is rejected; explicit endpoint exception allows it", () => {
  const url = "http://127.0.0.1:8080/stream";
  assert.equal(evaluateMediaEndpoint(url, {}).allowed, false);
  assert.equal(evaluateMediaEndpoint(url, { exceptions: ["http://127.0.0.1:8080/stream"] }).allowed, true);
  assert.equal(isAllowlistedEndpoint("http://127.0.0.1:8080/stream/part.mp4", ["http://127.0.0.1:8080/stream/"]), true);
  assert.deepEqual(sanitizeExceptions(["http://127.0.0.1:8080/stream", "not a url", "http://127.0.0.1:8080/stream"]), [
    "http://127.0.0.1:8080/stream",
  ]);
});

test("unknown VPN status is reported honestly, never off/on", () => {
  const s = networkStatus();
  assert.equal(s.vpn, "unknown");
  assert.match(s.reason, /unknown/i);
});
