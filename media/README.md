# Canonical media set

`bench-product.png` is the single canonical product image for every platform.
All adapters seed this exact file (same name, 1x1 dimensions, 70 bytes,
sha256 in `MANIFEST.json`) and reuse it for every logical product.

Rules:

- Never embed a second copy of the image in an adapter or fixture. Read the
  canonical file instead (`BENCH_MEDIA_FILE` overrides the in-container path).
- A platform that cannot store or serve the file must not run a media
  workload; declare the gap in `dataset.yaml`/capabilities instead.
- `node media/validate.js` statically checks the canonical checksum, the PNG
  dimensions, every seeding path, the Saleor tuned overlay, and the manifest
  tuning entry. It never starts a stack or sends load.
