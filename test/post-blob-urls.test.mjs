import test from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDataDir } from "./fixtures/isolated-data-dir.mjs";

setupIsolatedDataDir();
const { postBlobUrls } = await import("../server.mjs");

const HOST = "https://abc.public.blob.vercel-storage.com";

test("postBlobUrls returns the main image, carousel images and cover", () => {
  const urls = postBlobUrls({
    image: `${HOST}/planner/main.jpg`,
    images: [`${HOST}/planner/main.jpg`, `${HOST}/planner/slide2.jpg`, `${HOST}/planner/slide3.jpg`],
    coverImage: `${HOST}/planner/cover.jpg`
  });
  assert.deepEqual(urls.sort(), [
    `${HOST}/planner/cover.jpg`, `${HOST}/planner/main.jpg`, `${HOST}/planner/slide2.jpg`, `${HOST}/planner/slide3.jpg`
  ]);
});

test("postBlobUrls ignores Instagram proxy, Canva and empty values and removes duplicates", () => {
  const urls = postBlobUrls({
    image: "/api/instagram/image/123",
    images: ["", "https://export.canva.com/x.png", `${HOST}/planner/a.jpg`, `${HOST}/planner/a.jpg`],
    coverImage: ""
  });
  assert.deepEqual(urls, [`${HOST}/planner/a.jpg`]);
});

test("postBlobUrls tolerates a post with no pictures", () => {
  assert.deepEqual(postBlobUrls({}), []);
  assert.deepEqual(postBlobUrls(null), []);
});
