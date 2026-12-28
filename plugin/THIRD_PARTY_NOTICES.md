# Third-Party Notices

Caliper bundles and loads third-party open-source components under their respective licenses. Complete verbatim copyright notices and license texts for every Go, WebAssembly, and JavaScript component are shipped in [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt) and in individual license files under `THIRD_PARTY_NOTICES/`.

## OpenCASCADE / occt-import-js (LGPL-2.1)

- **Component:** `occt-import-js` v0.0.23 (WebAssembly wrapper around Open CASCADE Technology)
- **npm package integrity (`web/bun.lock`):** `sha512-RFfYQXYFX5C1mB1Aywm0ShcUKzXOr/VzTnlzhBSDJOR6YCAPt1HYCzeXWg1vwwjn/cUxwqRNhhtf1dlewoZYCQ==`
- **License:** GNU Lesser General Public License v2.1 (LGPL-2.1); Open CASCADE Technology is licensed under LGPL-2.1 with the Open CASCADE Exception.
- **Verbatim license text:** [THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md](THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md)
- **Corresponding source and rebuild materials:**
  - Upstream `occt-import-js` source tag: https://github.com/kovacsv/occt-import-js/tree/v0.0.23
  - Upstream Open CASCADE Technology (OCCT) source: https://github.com/Open-Cascade-SAS/OCCT
  - Exact CSP modification script shipped alongside this distribution: [THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs](THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs)
- **Modifications (2026-12-28):** `assets/wasm/occt-import-js.js` is derived from `occt-import-js@0.0.23/dist/occt-import-js.js` with Embind dynamic code generation replaced by closure-based dispatch (`craftInvokerFunction`, `emval_get_global`, `__emval_get_method_caller`) so STEP/IGES/BREP loading works under strict Content-Security-Policy. `assets/wasm/occt-import-js.wasm` is the unmodified upstream binary from `occt-import-js@0.0.23` (which retains 5 upstream Windows build assertion path strings `C:/Users/vkovacs/GitRepos/...`).
- **Artifact SHA-256 digests:**
  - Upstream `occt-import-js.js`: `3fb44ce11d00611f9b3f3c5775d520ebab48930c1f08279b7b1316f05f0d3379`
  - Modified `assets/wasm/occt-import-js.js`: `c7f34b648d83352c7e3f637e53b443e2dae4aab0be41d22ab4d99093dd8cb03a`
  - Unmodified `assets/wasm/occt-import-js.wasm`: `33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952`
- **Rebuild and replacement instructions (LGPL-2.1 Sections 4 and 6):** `assets/wasm/occt-import-js.js` and `assets/wasm/occt-import-js.wasm` are kept as separate files loaded dynamically in a Web Worker. To rebuild or replace them, install `occt-import-js@0.0.23` (or build from upstream OCCT + Emscripten source), run `node THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs --input <upstream/occt-import-js.js> --output assets/wasm/occt-import-js.js`, and copy `occt-import-js.wasm` alongside it under `assets/wasm/`.

## Additional Dynamically Loaded WASM & Go Libraries

- **Go Standard Library:** BSD-3-Clause ([THIRD_PARTY_NOTICES/go-stdlib-BSD-3-Clause.txt](THIRD_PARTY_NOTICES/go-stdlib-BSD-3-Clause.txt)).
- **klauspost/compress (`zstd` Go decoder):** BSD-3-Clause for `zstd` (Go Authors / Klaus Post); Apache-2.0 applies only to `gzhttp/*` ([THIRD_PARTY_NOTICES/klauspost-compress-LICENSE.txt](THIRD_PARTY_NOTICES/klauspost-compress-LICENSE.txt), https://github.com/klauspost/compress).
- **Google Draco (`assets/wasm/draco/`):** Apache-2.0 ([THIRD_PARTY_NOTICES/draco-Apache-2.0.txt](THIRD_PARTY_NOTICES/draco-Apache-2.0.txt), https://github.com/google/draco), `draco_decoder.wasm` SHA-256 `a680d927bed9cb864ddbd63521868891af2bfbe755092761b4837487618df8ac`.
- **rhino3dm (`assets/wasm/rhino3dm/`):** MIT License (Robert McNeel & Associates, [THIRD_PARTY_NOTICES/rhino3dm-MIT.txt](THIRD_PARTY_NOTICES/rhino3dm-MIT.txt), https://github.com/mcneel/rhino3dm). `rhino3dm.js` is patched for strict CSP on 2026-12-28 (`node THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs --rhino --input <upstream/rhino3dm.js> --output assets/wasm/rhino3dm/rhino3dm.js`); upstream JS SHA-256 `d596c47905b9c5b63c418de158f26e3f71b1957aed19478e135e05801c6fcb85`, modified JS SHA-256 `07b029382a40b3bf12e8255f7ba66e245fd6a36e871f245459011c5d175b2ed5`, unmodified WASM SHA-256 `6b2db3e30f39828d53aedcd8d55def981c2ad438747cc2cacd6a2f2d0f77acfc`.
- **meshoptimizer (`meshopt_decoder`):** MIT License (Copyright 2016-2024 Arseny Kapoulkine, [THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt](THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt), https://github.com/zeux/meshoptimizer).

## Bundled JavaScript Dependencies

Complete verbatim copyright notices and license texts for all bundled packages are included in [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt) and embedded inside the packaged `assets/workspace.html` header comment.

| Package | Version | License | Copyright / Source |
| --- | --- | --- | --- |
| `@floating-ui/core` | 1.8.1 | MIT | Copyright (c) 2021-present Floating UI contributors |
| `@floating-ui/dom` | 1.8.1 | MIT | Copyright (c) 2021-present Floating UI contributors |
| `@floating-ui/react-dom` | 2.1.10 | MIT | Copyright (c) 2021-present Floating UI contributors |
| `@floating-ui/utils` | 0.2.13 | MIT | Copyright (c) 2021-present Floating UI contributors |
| `@modelcontextprotocol/ext-apps` | 1.7.5 | MIT | copyright notice that is included in or attached to the work |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT | Copyright (c) 2024 Anthropic, PBC |
| `@openai/apps-sdk-ui` | 0.2.2 | MIT | Copyright 2025 OpenAI |
| `@radix-ui/react-collection` | 1.2.6 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-compose-refs` | 1.1.7 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-context` | 1.3.2 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-context-menu` | 2.5.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-direction` | 1.2.2 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-dismissable-layer` | 1.3.1 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-dropdown-menu` | 2.3.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-focus-guards` | 1.2.4 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-focus-scope` | 1.4.1 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-id` | 1.1.9 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-menu` | 2.3.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-popover` | 1.5.1 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-popper` | 1.5.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-portal` | 1.3.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-presence` | 1.1.17 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-primitive` | 2.2.6 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-roving-focus` | 1.3.1 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-slot` | 1.5.6 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-tooltip` | 1.5.3 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-callback-ref` | 1.1.9 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-controllable-state` | 1.3.6 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-effect-event` | 0.0.9 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-is-hydrated` | 0.1.5 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-layout-effect` | 1.1.8 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-use-size` | 1.1.10 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/react-visually-hidden` | 1.2.19 | MIT | Copyright (c) 2022 WorkOS |
| `@radix-ui/utils` | 0.0.8 | MIT | Copyright (c) 2022 WorkOS |
| `fflate` | 0.8.4 | MIT | Copyright (c) 2026 Arjun Barrett |
| `get-nonce` | 1.0.1 | MIT | Copyright (c) 2020 Anton Korzunov |
| `react` | 19.3.1 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| `react-dom` | 19.3.1 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| `react-remove-scroll` | 2.7.2 | MIT | Copyright (c) 2017 Anton Korzunov |
| `react-remove-scroll-bar` | 2.3.9 | MIT | Copyright (c) 2025 Anton Korzunov <thekashey@gmail.com> |
| `react-style-singleton` | 2.2.3 | MIT | Copyright (c) 2017 Anton Korzunov |
| `scheduler` | 0.28.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| `three` | 0.179.1 | MIT | Copyright © 2010-2025 three.js authors |
| `tslib` | 2.9.1 | 0BSD | Copyright (c) Microsoft Corporation. |
| `use-callback-ref` | 1.3.3 | MIT | Copyright (c) 2017 Anton Korzunov |
| `use-sidecar` | 1.1.3 | MIT | Copyright (c) 2017 Anton Korzunov |
| `zod` | 4.6.7 | MIT | Copyright (c) 2025 Colin McDonnell |
| `zod-to-json-schema` | 3.25.2 | ISC | Copyright (c) 2020, Stefan Terdell |
| `occt-import-js (Open CASCADE Technology WASM, CSP closure-patched JS)` | 0.0.23 | LGPL-2.1 | Copyright (C) 1991, 1999 Free Software Foundation, Inc.; occt-import-js by Viktor Kovacs (wraps Open CASCADE Technology) |
| `Go Standard Library` | go1.27.5 | BSD-3-Clause | Copyright 2009 The Go Authors. |
| `github.com/klauspost/compress (zstd)` | v1.21.0 | BSD-3-Clause (zstd; Apache-2.0 applies to gzhttp/* only) | Copyright (c) 2012 The Go Authors; Copyright (c) 2019 Klaus Post. |
| `Google Draco (glTF WASM decoder)` | bundled via three@0.179.1 | Apache-2.0 | Copyright 2016 The Draco Authors. |
| `rhino3dm (WASM decoder, CSP closure-patched)` | bundled via three@0.179.1 | MIT | Copyright (c) 2023 Robert McNeel & Associates |
| `meshoptimizer (meshopt_decoder)` | 0.22 (bundled via three@0.179.1) | MIT | Copyright (c) 2016-2024 Arseny Kapoulkine |
