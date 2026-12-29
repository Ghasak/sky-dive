# Third-party notices

| Name                                            | Used for                                           | Licence      |
| ----------------------------------------------- | -------------------------------------------------- | ------------ |
| react, react-dom                                | the interface, inside the app                      | MIT          |
| Electron                                        | the app shell (with Chromium and Node.js)          | MIT          |
| FluidAudio                                      | runs Parakeet v3, inside the helper                | Apache-2.0   |
| fastcluster (© Daniel Müllner and Google Inc.)  | part of FluidAudio                                 | BSD-2-Clause |
| vite, @vitejs/plugin-react, esbuild, vitest     | build and test                                     | MIT          |
| typescript                                      | type check                                         | Apache-2.0   |
| @types/node, @types/react, @types/react-dom     | type check                                         | MIT          |

The Parakeet TDT 0.6B v3 speech model (NVIDIA, CC-BY-4.0) is not part of this project. You provide it.

Full licence texts are in `node_modules/<name>/`, in `node_modules/electron/dist/LICENSES.chromium.html`,
and in `native/.build/checkouts/FluidAudio/` (`LICENSE` and `ThirdPartyLicenses/`).
