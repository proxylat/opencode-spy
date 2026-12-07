import assert from "node:assert/strict"
import http from "node:http"
import { describe, it, before, after } from "node:test"
import { isAllowedHost, isAllowedOrigin, server } from "./serve.mjs"

const DEFAULT_PORT = 7717

describe("Host and Origin validation", () => {
  it("accepts loopback Host headers with exact port", () => {
    assert.equal(isAllowedHost(`127.0.0.1:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedHost(`localhost:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedHost(`LOCALHOST:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedHost(`[::1]:${DEFAULT_PORT}`, DEFAULT_PORT), true)
  })

  it("rejects non-loopback or mismatched-port Host headers", () => {
    assert.equal(isAllowedHost(`evil.example:${DEFAULT_PORT}`, DEFAULT_PORT), false)
    assert.equal(isAllowedHost(`127.0.0.1:${DEFAULT_PORT + 1}`, DEFAULT_PORT), false)
    assert.equal(isAllowedHost("localhost", DEFAULT_PORT), false)
    assert.equal(isAllowedHost(`localhost.evil.example:${DEFAULT_PORT}`, DEFAULT_PORT), false)
    assert.equal(isAllowedHost(undefined, DEFAULT_PORT), false)
    assert.equal(isAllowedHost("", DEFAULT_PORT), false)
  })

  it("accepts absent or loopback Origin headers with exact port", () => {
    assert.equal(isAllowedOrigin(undefined, DEFAULT_PORT), true)
    assert.equal(isAllowedOrigin(`http://127.0.0.1:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedOrigin(`http://localhost:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedOrigin(`http://LOCALHOST:${DEFAULT_PORT}`, DEFAULT_PORT), true)
    assert.equal(isAllowedOrigin(`http://[::1]:${DEFAULT_PORT}`, DEFAULT_PORT), true)
  })

  it("rejects rebound or malformed Origin headers", () => {
    assert.equal(isAllowedOrigin(`http://evil.example:${DEFAULT_PORT}`, DEFAULT_PORT), false)
    assert.equal(isAllowedOrigin(`https://localhost:${DEFAULT_PORT}`, DEFAULT_PORT), false)
    assert.equal(isAllowedOrigin(`http://localhost:${DEFAULT_PORT + 1}`, DEFAULT_PORT), false)
    assert.equal(isAllowedOrigin(`http://localhost:${DEFAULT_PORT}/`, DEFAULT_PORT), false)
    assert.equal(isAllowedOrigin("null", DEFAULT_PORT), false)
    assert.equal(isAllowedOrigin("", DEFAULT_PORT), false)
  })
})

describe("HTTP handler Host and Origin enforcement", () => {
  let listenPort = 0

  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        listenPort = server.address().port
        resolve()
      })
    })
  })

  after(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  function requestWithHeaders(host, origin) {
    return new Promise((resolve, reject) => {
      const headers = { Host: host }

      if (origin !== undefined) headers.Origin = origin

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: listenPort,
          path: "/api/root",
          method: "GET",
          headers,
        },
        (res) => {
          res.resume()
          res.on("end", () => resolve(res.statusCode))
        },
      )

      req.on("error", reject)
      req.end()
    })
  }

  it("allows valid loopback Host without Origin", async () => {
    assert.equal(await requestWithHeaders(`127.0.0.1:${DEFAULT_PORT}`), 200)
    assert.equal(await requestWithHeaders(`localhost:${DEFAULT_PORT}`), 200)
    assert.equal(await requestWithHeaders(`[::1]:${DEFAULT_PORT}`), 200)
  })

  it("allows valid loopback Host with matching loopback Origin", async () => {
    assert.equal(
      await requestWithHeaders(`127.0.0.1:${DEFAULT_PORT}`, `http://127.0.0.1:${DEFAULT_PORT}`),
      200,
    )
    assert.equal(
      await requestWithHeaders(`localhost:${DEFAULT_PORT}`, `http://localhost:${DEFAULT_PORT}`),
      200,
    )
  })

  it("rejects rebound attacker Host with 403", async () => {
    assert.equal(await requestWithHeaders(`evil.example:${DEFAULT_PORT}`), 403)
  })

  it("rejects rebound attacker Origin with 403", async () => {
    assert.equal(
      await requestWithHeaders(`127.0.0.1:${DEFAULT_PORT}`, `http://evil.example:${DEFAULT_PORT}`),
      403,
    )
  })
})
