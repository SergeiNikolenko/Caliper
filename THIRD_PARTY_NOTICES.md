# Third-Party Notices

Caliper bundles and loads third-party open-source components under their respective licenses. Complete verbatim copyright notices and license texts for every Rust, WebAssembly, and JavaScript component are shipped in [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt) and in individual license files under `THIRD_PARTY_NOTICES/`.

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

## Additional Dynamically Loaded WASM & Rust Libraries

- **Rust Standard Library & Backend Crates:** MIT / Apache-2.0 / BSD-3-Clause / BSD-2-Clause / Unicode-3.0 (including `zstd`/`zstd-sys`, `tokio`, `serde`, `rustix`, `zip`, `flate2`, `quick-xml`, `sha2`; see [THIRD_PARTY_NOTICES/rust-stdlib-MIT-Apache-2.0.txt](THIRD_PARTY_NOTICES/rust-stdlib-MIT-Apache-2.0.txt) and [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt)).
- **Google Draco (`assets/wasm/draco/`):** Apache-2.0 ([THIRD_PARTY_NOTICES/draco-Apache-2.0.txt](THIRD_PARTY_NOTICES/draco-Apache-2.0.txt), https://github.com/google/draco), `draco_decoder.wasm` SHA-256 `a680d927bed9cb864ddbd63521868891af2bfbe755092761b4837487618df8ac`.
- **rhino3dm (`assets/wasm/rhino3dm/`):** MIT License (Robert McNeel & Associates, [THIRD_PARTY_NOTICES/rhino3dm-MIT.txt](THIRD_PARTY_NOTICES/rhino3dm-MIT.txt), https://github.com/mcneel/rhino3dm). `rhino3dm.js` is patched for strict CSP on 2026-12-28 (`node THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs --rhino --input <upstream/rhino3dm.js> --output assets/wasm/rhino3dm/rhino3dm.js`); upstream JS SHA-256 `d596c47905b9c5b63c418de158f26e3f71b1957aed19478e135e05801c6fcb85`, modified JS SHA-256 `07b029382a40b3bf12e8255f7ba66e245fd6a36e871f245459011c5d175b2ed5`, unmodified WASM SHA-256 `6b2db3e30f39828d53aedcd8d55def981c2ad438747cc2cacd6a2f2d0f77acfc`.
- **meshoptimizer (`meshopt_decoder`):** MIT License (Copyright 2016-2024 Arseny Kapoulkine, [THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt](THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt), https://github.com/zeux/meshoptimizer).

## Bundled Dependencies (JavaScript, WebAssembly, and Rust)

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
| `Rust Standard Library` | rustc 1.100.1 (20ddd0171 2026-11-25) | MIT OR Apache-2.0 | Copyright (c) The Rust Project Developers. |
| `Google Draco (glTF WASM decoder)` | bundled via three@0.179.1 | Apache-2.0 | Copyright 2016 The Draco Authors. |
| `rhino3dm (WASM decoder, CSP closure-patched)` | bundled via three@0.179.1 | MIT | Copyright (c) 2023 Robert McNeel & Associates |
| `meshoptimizer (meshopt_decoder)` | 0.22 (bundled via three@0.179.1) | MIT | Copyright (c) 2016-2024 Arseny Kapoulkine |
| `rust:adler2` | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | Copyright (C) Jonas Schievink <jonasschievink@gmail.com> |
| `rust:aho-corasick` | 1.1.5 | Unlicense OR MIT | Copyright (c) 2015 Andrew Gallant |
| `rust:autocfg` | 1.5.2 | Apache-2.0 OR MIT | Copyright (c) 2018 Josh Stone |
| `rust:base64` | 0.22.1 | MIT OR Apache-2.0 | Copyright (c) 2015 Alice Maz |
| `rust:bitflags` | 2.13.2 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers |
| `rust:block-buffer` | 0.10.4 | MIT OR Apache-2.0 | Copyright (c) 2018-2019 The RustCrypto Project Developers |
| `rust:cc` | 1.16.0 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:cfg-if` | 1.0.5 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:chrono` | 0.4.46 | MIT OR Apache-2.0 | Copyright (c) 2014, Kang Seonghoon. |
| `rust:core-foundation-sys` | 0.8.7 | MIT OR Apache-2.0 | Copyright (c) 2012-2013 Mozilla Foundation |
| `rust:cpufeatures` | 0.2.17 | MIT OR Apache-2.0 | Copyright (c) 2020-2025 The RustCrypto Project Developers |
| `rust:crc32fast` | 1.5.6 | MIT OR Apache-2.0 | Copyright (c) 2018 Sam Rijs, Alex Crichton and contributors |
| `rust:crypto-common` | 0.1.7 | MIT OR Apache-2.0 | Copyright (c) 2021 RustCrypto Developers |
| `rust:csv` | 1.4.0 | Unlicense/MIT | Copyright (c) 2015 Andrew Gallant |
| `rust:csv-core` | 0.1.13 | Unlicense/MIT | Copyright (c) 2015 Andrew Gallant |
| `rust:digest` | 0.10.7 | MIT OR Apache-2.0 | Copyright (c) 2017 Artyom Pavlov |
| `rust:equivalent` | 1.0.3 | Apache-2.0 OR MIT | Copyright (c) 2016--2023 |
| `rust:errno` | 0.3.15 | MIT OR Apache-2.0 | Copyright (c) 2014 Chris Wong |
| `rust:find-msvc-tools` | 0.1.18 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:flate2` | 1.2.0 | MIT OR Apache-2.0 | Copyright (c) 2014-2026 Alex Crichton |
| `rust:generic-array` | 0.14.7 | MIT | Copyright (c) 2015 Bartłomiej Kamiński |
| `rust:getrandom` | 0.4.4 | MIT OR Apache-2.0 | Copyright (c) 2018-2026 The rust-random Project Developers |
| `rust:hashbrown` | 0.17.2 | MIT OR Apache-2.0 | Copyright (c) 2016 Amanieu d'Antras |
| `rust:hex` | 0.4.3 | MIT OR Apache-2.0 | Copyright (c) 2013-2014 The Rust Project Developers. |
| `rust:iana-time-zone` | 0.1.65 | MIT OR Apache-2.0 | Copyright 2020 Andrew Straw; Copyright (c) 2020 Andrew D. Straw |
| `rust:indexmap` | 2.15.0 | Apache-2.0 OR MIT | Copyright (c) 2016--2017 |
| `rust:itoa` | 1.0.19 | MIT OR Apache-2.0 | David Tolnay <dtolnay@gmail.com> |
| `rust:jobserver` | 0.1.36 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:libc` | 0.2.192 | MIT OR Apache-2.0 | Copyright (c) The Rust Project Developers |
| `rust:linux-raw-sys` | 0.12.1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | Dan Gohman <dev@sunfishcode.online> |
| `rust:lock_api` | 0.4.14 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers |
| `rust:memchr` | 2.8.4 | Unlicense OR MIT | Copyright (c) 2015 Andrew Gallant |
| `rust:miniz_oxide` | 0.9.1 | MIT OR Zlib OR Apache-2.0 | Copyright 2013-2014 RAD Game Tools and Valve Software; Copyright 2010-2014 Rich Geldreich and Tenacious Software LLC; Copyright (c) 2020 Frommi |
| `rust:mio` | 1.2.6 | MIT | Copyright (c) 2014 Carl Lerche and other MIO contributors |
| `rust:num-traits` | 0.2.19 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers |
| `rust:parking_lot` | 0.12.5 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers |
| `rust:parking_lot_core` | 0.9.12 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers |
| `rust:percent-encoding` | 2.3.2 | MIT OR Apache-2.0 | Copyright (c) 2013-2025 The rust-url developers |
| `rust:pin-project-lite` | 0.2.19 | Apache-2.0 OR MIT | https://github.com/taiki-e/pin-project-lite |
| `rust:pkg-config` | 0.3.34 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:proc-macro2` | 1.0.113 | MIT OR Apache-2.0 | David Tolnay <dtolnay@gmail.com>, Alex Crichton <alex@alexcrichton.com> |
| `rust:quick-xml` | 0.42.0 | MIT | Copyright (c) 2016 Johann Tuffe |
| `rust:quote` | 1.0.47 | MIT OR Apache-2.0 | David Tolnay <dtolnay@gmail.com> |
| `rust:regex` | 1.13.2 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers |
| `rust:regex-automata` | 0.4.19 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers |
| `rust:regex-syntax` | 0.8.12 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers; Copyright © 1991-2018 Unicode, Inc. All rights reserved. |
| `rust:rustc-hash` | 2.1.5 | Apache-2.0 OR MIT | The Rust Project Developers |
| `rust:rustix` | 1.1.7 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | Dan Gohman <dev@sunfishcode.online>, Jakub Konka <kubkon@jakubkonka.com> |
| `rust:ryu` | 1.0.23 | Apache-2.0 OR BSL-1.0 | David Tolnay <dtolnay@gmail.com> |
| `rust:scopeguard` | 1.2.0 | MIT OR Apache-2.0 | Copyright (c) 2016-2019 Ulrik Sverdrup "bluss" and scopeguard developers |
| `rust:serde` | 1.0.230 | MIT OR Apache-2.0 | Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `rust:serde_core` | 1.0.230 | MIT OR Apache-2.0 | Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `rust:serde_derive` | 1.0.230 | MIT OR Apache-2.0 | Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `rust:serde_json` | 1.0.157 | MIT OR Apache-2.0 | https://github.com/serde-rs/json |
| `rust:sha2` | 0.10.9 | MIT OR Apache-2.0 | Copyright (c) 2006-2009 Graydon Hoare |
| `rust:sha2-asm` | 0.6.4 | MIT | Copyright (c) 2020 RustCrypto Developers |
| `rust:shlex` | 2.0.1 | MIT OR Apache-2.0 | Copyright 2015 Nicholas Allegra (comex).; Copyright (c) 2015 Nicholas Allegra (comex). |
| `rust:signal-hook-registry` | 1.4.9 | MIT OR Apache-2.0 | Copyright (c) 2017 tokio-jsonrpc developers |
| `rust:simd-adler32` | 0.3.10 | MIT | Copyright (c) [2021] [Marvin Countryman] |
| `rust:smallvec` | 1.16.7 | MIT OR Apache-2.0 | Copyright (c) 2018 The Servo Project Developers |
| `rust:socket2` | 0.6.7 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton |
| `rust:subtle` | 2.6.1 | BSD-3-Clause | Copyright (c) 2016-2017 Isis Agora Lovecruft, Henry de Valence. All rights reserved. |
| `rust:syn` | 3.0.12 | MIT OR Apache-2.0 | David Tolnay <dtolnay@gmail.com> |
| `rust:tokio` | 1.55.1 | MIT | Copyright (c) Tokio Contributors |
| `rust:tokio-macros` | 2.7.2 | MIT | Copyright (c) 2019 Yoshua Wuyts |
| `rust:typenum` | 1.20.1 | MIT OR Apache-2.0 | Copyright 2014 Paho Lurie-Gregg; Copyright (c) 2014 Paho Lurie-Gregg |
| `rust:unicode-ident` | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 | Copyright © 1991-2023 Unicode, Inc. |
| `rust:uuid` | 1.30.0 | Apache-2.0 OR MIT | Copyright (c) 2014 The Rust Project Developers |
| `rust:version_check` | 0.9.5 | MIT/Apache-2.0 | Copyright (c) 2017-2018 Sergio Benitez |
| `rust:zip` | 2.6.1 | MIT | Copyright (c) 2014 Mathijs van de Nes |
| `rust:zmij` | 1.0.23 | MIT | David Tolnay <dtolnay@gmail.com> |
| `rust:zstd` | 0.13.6 | BSD-3-Clause | Copyright (c) 2026, Alexandre Bury |
| `rust:zstd-safe` | 7.4.2 | BSD-3-Clause | Copyright (c) 2026, Alexandre Bury |
| `rust:zstd-sys` | 2.2.1+zstd.1.6.0 | BSD-3-Clause AND BSD-2-Clause | Copyright (c) 2026, Alexandre Bury; Copyright (C) 2013-2016, Yann Collet.; Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved. |
