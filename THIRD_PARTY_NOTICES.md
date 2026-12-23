# Third-party notices

Antria's own code is MIT licensed (see [LICENSE](LICENSE)). It also includes work by other people,
under their own licences. Thank you to all of them.

## Bundled skills (`fleet-office/bundled-skills/`)

| Skills | From | Licence |
| --- | --- | --- |
| benchmark, browse, careful, context-save, design-consultation, design-review, document-generate, guard, health, investigate, land-and-deploy, make-pdf, office-hours, plan-ceo-review, qa, review, scrape, setup-deploy, ship, spec | [gstack](https://github.com/garrytan/gstack) | MIT, Copyright (c) 2026 Garry Tan |
| design-taste-frontend, minimalist-ui, redesign-existing-projects | [taste-skill](https://github.com/Leonxlnx/taste-skill) | MIT, Copyright (c) 2026 Leonxlnx |
| ig-audience-insights, ig-caption-writer, ig-carousel-planner, ig-content-planner, ig-hashtag-strategist, ig-hook-extractor, ig-humanizer, ig-profile-optimizer, ig-repurposer | [instagram-skills](https://github.com/sergebulaev/instagram-skills) | MIT, Copyright (c) 2026 Sergey Bulaev |
| caveman, caveman-commit, caveman-compress, caveman-help, caveman-review, caveman-stats | [caveman](https://github.com/JuliusBrussee/caveman) | [Apache-2.0](LICENSES/Apache-2.0.txt), [notice](LICENSES/NOTICE-caveman.txt) |
| graphify | [graphify](https://github.com/Graphify-Labs/graphify) | [Apache-2.0](LICENSES/Apache-2.0.txt), [notice](LICENSES/NOTICE-graphify.txt) |

Some of these were adapted for Antria, for example to work without a terminal, and may differ from
the originals.

Two further skills are used by the released app but are not redistributed here, because their
repositories publish no licence: `remotion-best-practices`
([remotion-dev/skills](https://github.com/remotion-dev/skills)) and `excalidraw-diagram`
([coleam00/excalidraw-diagram-skill](https://github.com/coleam00/excalidraw-diagram-skill)).
`scripts/fetch-optional-skills.sh` downloads them from their authors.

## Whiteboard (`fleet-office/public/vendor/excalidraw/`)

[Excalidraw](https://github.com/excalidraw/excalidraw), MIT, Copyright (c) 2020 Excalidraw, bundled
with React (MIT, Copyright (c) Meta Platforms, Inc. and affiliates) and Excalidraw's other
dependencies. The unused Firebase
settings of Excalidraw's own site are removed from the bundle.

The fonts in `fonts/` are distributed by Excalidraw: Excalifont, Virgil, Xiaolai, Nunito, Lilita One,
Assistant, Cascadia Code and Liberation Sans under the
[SIL Open Font License 1.1](LICENSES/OFL-1.1.txt), and Comic Shanns under MIT.

## Drawings (`docs/figures/kit/`)

The [Anatomy](https://github.com/wheresryan22/anatomy) isometric kit, MIT, Copyright (c) 2026 Ryan. Its licence is in
[docs/figures/kit/LICENSE](docs/figures/kit/LICENSE).

## Packages installed by npm

Each package keeps its own licence in `node_modules`. The full list is in the two
`package-lock.json` files.

## Logos

Connector and product logos belong to their owners and are used only to identify those products.

## MIT licence text

This text applies to each MIT-licensed work above, with the copyright line given beside it.

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
