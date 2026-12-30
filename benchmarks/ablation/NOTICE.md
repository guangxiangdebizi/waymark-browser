# Sources and licences for the benchmark harness

## WebArena

Copyright the WebArena authors. The [Apache License, Version 2.0](licenses/Apache-2.0.txt) applies to material from [WebArena](https://github.com/web-arena-x/webarena) at revision `dce04686a56253aefba7b18a4fa0937cf1dc987b`.

- [official.ts](webarena/official.ts) ports parts of `evaluation_harness/evaluators.py` and `evaluation_harness/helper_functions.py` to TypeScript.
- [pyref_official.py](webarena/pyref_official.py) adapts the same functions to compare scores on local pages. Both files describe the changes at the top.
- [postmill.ts](webarena/postmill.ts) and the [manifest](test/ablation_webarena_manifest.test.ts), [score](test/ablation_webarena_official.test.ts) and [browser](test/ablation_r8_official.test.ts) tests use selected task identifiers, paths and expected values from the benchmark. The pages in the tests are local fixtures. [pin.ts](webarena/pin.ts) identifies the full task list and its checksum. The list lives outside this repository.
- [helpers.ts](webarena/helpers.ts) ports the helpers of `evaluation_harness/helper_functions.py` that ask a live site; the changes are listed at the top. [original_helpers.py](test/substitute/original_helpers.py) runs the original file, which is not in this repository, for a comparison.
- [sites.ts](webarena/sites.ts) states archive names, ports, start commands, address settings, login pages and the benchmark's public test accounts from `environment_docker/README.md`, `browser_env/env_config.py` and `browser_env/auto_login.py`.

## Postmill

Copyright (c) 2016-2017 Emma. [Postmill](https://gitlab.com/postmill/Postmill) is under the zlib licence. No file of it is in this repository. [postmill.mjs](test/substitute/postmill.mjs) is a stand-in written for the tests; it uses Postmill's routes, form field names and CSS class names (revision `8cc13eb9d0b2d4c4b397beab704de89dff528303`), and [evidence.ts](webarena/evidence.ts) reads its tables by their names.

## WorkArena and BrowserGym

Copyright ServiceNow. [Apache License, Version 2.0](licenses/Apache-2.0.txt).

[export_l1.py](workarena/export_l1.py) calls [WorkArena](https://github.com/ServiceNow/WorkArena) and [BrowserGym](https://github.com/ServiceNow/BrowserGym) to write a [list of task IDs, seeds and settings](workarena/l1-curriculum.v1.jsonl). The [metadata](workarena/l1-curriculum.v1.meta.json) records both revisions.

## Python

[Python Software Foundation License Version 2](licenses/PSF-2.0.txt).

[pyHtmlEntities.json](webarena/pyHtmlEntities.json) contains CPython 3.12.10's HTML entity table, invalid character references and invalid code points converted to JSON. [pyCompat.ts](webarena/pyCompat.ts) uses these data and implements the parts of Python URL parsing, HTML character decoding and string conversion that the evaluator needs in TypeScript.
