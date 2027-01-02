# Third-Party Licenses & Notices

AgentHub's original source code in this repository is licensed under the **MIT + NO CLAUDE License (`MITNC-1.0` / `LicenseRef-MITNC-1.0`)** (see [LICENSE](./LICENSE)).

All external companion tools and third-party libraries remain governed by their own respective upstream open-source licenses. AgentHub does **not** re-license any upstream project under `MITNC-1.0`.

---

## 1. Companion Open-Source Tools (Invoked via CLI / HTTP, Not Bundled)

AgentHub orchestrates and integrates with the following independent open-source tools on the user's machine or self-hosted server:

| Project | License | Upstream Repository | Role in AgentHub |
| :--- | :--- | :--- | :--- |
| **ai-memory** | MIT | https://github.com/akitaonrails/ai-memory | Cross-agent session recording, project memory, and handoffs |
| **teamai-cli** (`TeamAI`) | MIT (Copyright © 2026 Tencent) | https://github.com/Tencent/teamai-cli | Git-backed distribution of shared rules, skills, agents, and docs across AI tools |

---

## 2. Node.js / npm Dependencies

All direct and transitive runtime/build packages declared in `package.json` and `package-lock.json` are permissively licensed (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, CC-BY-4.0, 0BSD, BlueOak-1.0.0). No GPL/AGPL/LGPL npm dependencies are used.

Key direct dependencies include:

| Package | License | Upstream |
| :--- | :--- | :--- |
| `fastify` | MIT | https://github.com/fastify/fastify |
| `@modelcontextprotocol/sdk` | MIT | https://github.com/modelcontextprotocol/typescript-sdk |
| `zod` | MIT | https://github.com/colinhacks/zod |
| `react`, `react-dom` | MIT | https://github.com/facebook/react |
| `vite`, `@vitejs/plugin-react` | MIT | https://github.com/vitejs/vite |
| `typescript` | Apache-2.0 | https://github.com/microsoft/TypeScript |
| `esbuild` | MIT | https://github.com/evanw/esbuild |
| `vitest` | MIT | https://github.com/vitest-dev/vitest |

---

## 3. Rust / Cargo Dependencies (Desktop App: `apps/desktop/src-tauri`)

The native desktop shell is built with Tauri v2 and Rust crates primarily licensed under MIT, Apache-2.0, BSD, ISC, Unicode-3.0, or Zlib. No GPL/AGPL crates are used.

Key direct crates:

| Crate | License | Upstream |
| :--- | :--- | :--- |
| `tauri`, `tauri-build` | MIT OR Apache-2.0 | https://github.com/tauri-apps/tauri |
| `reqwest` | MIT OR Apache-2.0 | https://github.com/seanmonstar/reqwest |
| `serde`, `serde_json` | MIT OR Apache-2.0 | https://github.com/serde-rs/serde |
| `tokio` | MIT | https://github.com/tokio-rs/tokio |
| `sha2` | MIT OR Apache-2.0 | https://github.com/RustCrypto/hashes |
| `dirs` | MIT OR Apache-2.0 | https://github.com/dirs-dev/dirs-rs |

### MPL-2.0 Notice (`option-ext`)

The desktop binary links unmodified transitive crate **`option-ext` v0.2.0** (pulled via `dirs` / `tauri` / `wry`), which is licensed under the **Mozilla Public License 2.0 (MPL-2.0)**.

- **Upstream source code**: https://github.com/soc/option-ext (and https://crates.io/crates/option-ext/0.2.0)
- **MPL-2.0 License text**: https://www.mozilla.org/en-US/MPL/2.0/
- **Compliance note**: Under MPL-2.0 §3.3 (Distribution of a Larger Work), `option-ext` is used strictly unmodified as a separate crate; its source code remains available under MPL-2.0 at the upstream links above.
