# Test fixtures

`hidream_full_example.prompt.json` and `hidream_full_example.workflow.json` are the exact `prompt` and `workflow` text chunks of one real ComfyUI image. The tests put them into a small generated PNG.

- Source: <https://raw.githubusercontent.com/comfyanonymous/ComfyUI_examples/master/hidream/hidream_full_example.png>
- Repository commit when copied: `f9431bb000ce792094ff345446e22cac1ea6cef3`
- Licence: the repository's [LICENSE](https://github.com/comfyanonymous/ComfyUI_examples/blob/master/LICENSE) says "Permission to use, copy, modify, and/or distribute these workflows for any purpose with or without fee is hereby granted." The workflows are provided "as is", without warranty.

| File | Bytes | SHA-256 |
|---|---|---|
| `hidream_full_example.prompt.json` | 1,951 | `49781d9e8438d2511aadc269c48280ebf62bbb021bd947a56ce7bfe7af63efcd` |
| `hidream_full_example.workflow.json` | 5,782 | `8d3e6a22db20d92587076fd3f6ab62f272afdbc9c77a28c90bc21e2382d98f51` |
| `hidream_full_example.png` (not included) | 1,491,070 | `e8db2c11b83f0698ff0afcae9fbb802fa038ec228ba4ee84b7f25cbacc673321` |

The licence names the workflows, not the pictures, so the PNG itself is not included. To run the test on the original file:

```bash
REAL_IMAGE=download npm test
REAL_IMAGE=/path/to/hidream_full_example.png npm test
```
