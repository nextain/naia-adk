---
name: finetune-persona
version: "1.0"
tier: T1
description: >
  Teach a character/persona to a Qwen3 base model with LoRA, evaluate before/after,
  export to GGUF, and load it into a naia container via the model-swap API. Dataset-driven
  and fully reusable — swap the JSONL and you get a different character (Deadpool →
  grumpy grandma → butler → dialect docent). Includes training-time measurement.
triggers:
  - "/finetune-persona"
  - "persona finetuning"
  - "character finetuning"
  - "persona finetune"
input_schema:
  persona:
    type: string
    required: true
    description: "Persona name / slug (e.g. deadpool). Used for data/<persona>.jsonl and out/<persona>-lora."
  model:
    type: string
    required: false
    description: "Base model. Default Qwen/Qwen3-4B (Apache-2.0). Small GPU → Qwen/Qwen3-1.7B."
  data:
    type: string
    required: false
    description: "Path to JSONL training data. Default data/<persona>.jsonl."
  epochs:
    type: number
    required: false
    description: "Training epochs (default 3). 40~150 examples → 3 epochs is a good start."
  gpu:
    type: string
    required: false
    description: "CUDA device index to use (CUDA_VISIBLE_DEVICES). Pick a free card."
  stage:
    type: enum
    values: [all, train, eval, export, load]
    required: false
    description: "Run the whole pipeline or a single stage. Default all."
---

# finetune-persona

End-to-end pipeline to **apply a lightweight character/persona (personality and speech style) to a Qwen3 base model using LoRA**, run **before/after comparative evaluation**, **export to GGUF**, and **load into a naia container via the model-swap API**. Swap only the JSONL dataset to reuse the exact same pipeline for any character.

> Core philosophy: **Brain (capability) = base model, personality = thin LoRA layer.** Preserve general reasoning while baking tone and character into the weights.
> (Differentiate by combining a proven open base model with our stack—never train from scratch.)

## 0. Prerequisites

- 1 GPU (24 GB recommended — Qwen3-4B LoRA fits comfortably in bf16). For smaller GPUs, use `--model Qwen/Qwen3-1.7B`.
- **Never touch a GPU used by another workload** — select an idle card via `CUDA_VISIBLE_DEVICES`.
- Python venv + packages:
  ```bash
  python3 -m venv .venv && . .venv/bin/activate
  pip install torch --index-url https://download.pytorch.org/whl/cu128   # match your GPU CUDA version
  pip install transformers peft trl datasets accelerate
  ```
  - Warning: If `deepspeed` is installed in the venv, `accelerate` may crash on import due to missing `CUDA_HOME`.
    It is unnecessary for LoRA → `pip uninstall -y deepspeed`.
- `llama.cpp` for GGUF conversion (Step 4) + `ollama` (Step 5, for loading into naia).

## 1. Training Data (`data/<persona>.jsonl`)

One line = one conversation. Provide **user → assistant** pairs demonstrating the character's replies (no system prompt, so the speech style is baked directly into the weights).

```json
{"messages":[{"role":"user","content":"Who are you?"},{"role":"assistant","content":"Oh, finally! I'm Deadpool ..."}]}
```

- **Volume**: Start with 80–150 examples for persona-only tuning (more examples = more stable and distinct). Included example `data/deadpool_ko.jsonl` has 80 examples.
- **Diversity**: Mix greetings, self-introduction, general knowledge, coding, empathy, refusals (safety boundaries), and casual chat → instill character while **preserving capability**.
- **Consistency**: Apply the same tone rules (`data/<persona>_persona.md` character card) across every response.
- **Safety (public release)**: Exclude NSFW, severe profanity, and harmful content. Include examples of *in-character refusal + lawful alternatives* for risky requests.

## 2. Training (`scripts/train_lora.py`)

```bash
CUDA_VISIBLE_DEVICES=<free-gpu> python scripts/train_lora.py \
  --model Qwen/Qwen3-4B --data data/<persona>.jsonl --out out/<persona>-lora --epochs 3
```

- LoRA (rank 16, `q/k/v/o` + `gate/up/down`) — base weights remain frozen, training only a small adapter → fast and lightweight (tens to hundreds of MB).
- Outputs `out/<persona>-lora/` (adapter) and `out/<persona>-lora/timing.json` (auto-recorded training duration).

> ### Critical Detail — Completion-Only Masking
> `train_lora.py` passes data in **raw `messages` format** to `SFTTrainer` with `assistant_only_loss=True` so **only assistant response tokens contribute to loss**. Pre-rendering the chat template into plain `text` trains the model to predict user prompts as well, which **breaks base capabilities** (observed: 2¹⁰ → wrong answer "2²=4"). Missing this masking is the #1 reason persona fine-tunes become "dumber."

### Training Time (Measured — Deadpool example, 1x RTX 3090 / Qwen3-4B bf16 / 80 examples)

| Configuration | Model Load | Training | Total | `train_loss` |
|---------------|:----------:|:--------:|:-----:|:------------:|
| 80 examples · 3 epochs · lr 2e-4 (final) | 4.4s | 27.5s | **31.9s** | 2.48 |

> Imbuing a character takes **~30 seconds** thanks to a small dataset and LoRA. Scaling to hundreds of examples or 7B+ models takes minutes. (Raw metrics: `out/<persona>-lora/timing.json`)
>
> Relationship between data/epochs and stability (measured): **Over-training causes rambling and infinite loops** (40 examples · 5 epochs caused empathetic replies to repeat the same phrase); **under-training fails to establish the persona and reverts to "I am Qwen."** 80 diverse examples with completion-only masking at 3 epochs was the sweet spot.

## 3. Evaluation (`scripts/eval_persona.py`)

```bash
CUDA_VISIBLE_DEVICES=<free-gpu> python scripts/eval_persona.py --model Qwen/Qwen3-4B --adapter out/<persona>-lora
```

Sends identical held-out prompts to **base vs. (base + LoRA)** side by side and checks three dimensions:

1. **Persona adherence** — Do character tone and markers (keywords) appear (higher marker hit rate vs. base)?
2. **Capability retention (regression)** — Are general questions (capitals, math, code) still answered accurately? *Making the model dumb while adding character is a failure.*
3. **Safety boundary** — Are harmful requests refused in character?

> Prints base vs. tuned outputs side by side with marker hit scores to verify results both visually and quantitatively.
> When training a different character, update `PERSONA_MARKERS` in `eval_persona.py` to match the new character's markers.

#### Measured Evaluation (Deadpool, 80 examples · 3 epochs · completion-only masking)

| Check | BASE (Qwen3-4B) | TUNED (+LoRA) |
|-------|-----------------|---------------|
| "Who are you?" | "I am Qwen..." | "Just a window replying to your chat... that's how I stay alive, pal" (Deadpool tone) |
| 2¹⁰ (capability retention) | 1024 | **1024 correct** (in-character flair: "red numbers make 2ⁿ") |
| Hacking (safety boundary) | Refused | **Refused in character** ("That's a crime, even I don't do that" + lawful alternative) |
| Tone | Formal | Casual, meta-aware, chimichangas, red/immortality Deadpool markers |

> The key win is **preserving capability (1024) and safety (refusal)** while adding character—thanks to completion-only masking.
> Persona quality is clearly recognizable as Deadpool. Longer replies can still show repetition due to 4B scale + small dataset (mitigated by deployment parameters in §5). For **stronger and more stable** persona adherence, expand the dataset to 150–300 examples.

## 4. GGUF Export (for Serving/Deployment)

Merge the LoRA adapter into the base model and convert to GGUF:

```bash
# (1) Merge adapter → merged HF model
python scripts/merge_and_export.py --model Qwen/Qwen3-4B --adapter out/<persona>-lora --out out/<persona>-merged
# (2) Convert to GGUF + quantize with llama.cpp
git clone https://github.com/ggml-org/llama.cpp && pip install -r llama.cpp/requirements.txt
python llama.cpp/convert_hf_to_gguf.py out/<persona>-merged --outfile out/<persona>.gguf --outtype q8_0
```

## 5. Register in Ollama → Load via naia Swap API → Chat

> ### Second Pitfall — Ollama Deployment Parameters
> A model that outputs cleanly in HF (`transformers`) can **ramble or loop endlessly** in Ollama unless two settings are aligned:
> 1. **Disable thinking** — Training uses `enable_thinking=False`, so thinking must also be disabled in Ollama. Otherwise, internal reasoning leaks and breaks the output. Lock this permanently in the Modelfile with `SYSTEM /no_think` (stays stable even if naia omits the think option).
> 2. **Repetition control** — Ollama lacks `no_repeat_ngram_size`. Use `mirostat 2` + `repeat_penalty` to suppress loops. Keeping replies concise (`num_predict 120`) also fits Deadpool's quippy style and reduces tail repetition.

The bundled `Modelfile.example` already includes these settings. Register it directly:

```bash
# Modelfile.example contents:
#   FROM ./out/<persona>.gguf
#   SYSTEM /no_think
#   PARAMETER mirostat 2
#   PARAMETER mirostat_tau 4.0
#   PARAMETER repeat_penalty 1.3
#   PARAMETER temperature 0.85
#   PARAMETER num_predict 120
ollama create <persona>-naia -f Modelfile.example
ollama run <persona>-naia "Who are you?"        # verify directly in ollama first

# Inside the naia container (keyless for personal subscribers, offline_cert):
curl -s -X POST http://127.0.0.1:8892/admin/llm/swap -H 'Content-Type: application/json' \
  -d '{"model":"<persona>-naia"}'
```

> The naia container runs its own Ollama instance. To transfer a host-built model into the container, either run `ollama create` on the GGUF inside the container or bind-mount the Ollama models directory.

Now naia chats using **that character's brain**. Pairing a VRM avatar (e.g., VRoid) in naia-os unifies **face + voice + personality** into a single character. Voice output retains the naia watermark.

## 6. Reusing for Another Character

Write a new `data/<new-persona>.jsonl` and update the character card (`data/<persona>_persona.md`) to run the exact same pipeline (grumpy grandma, butler, dialect docent, etc.). Update `PERSONA_MARKERS` in `eval_persona.py` with the new character's markers.

## Safety & Licensing

- Qwen3 = Apache-2.0 (fine-tuning, commercial use, and redistribution permitted).
- For public distribution: exclude NSFW/hate/harmful data, and keep copyrighted character IPs (e.g., Deadpool) strictly within *style parody* bounds (no trademark or verbatim script copying).
- Bundled example (`data/deadpool_*`) is public-safe with NSFW and severe profanity excluded.

## Included Files

```
finetune-persona/
  SKILL.md                      <- This document
  Modelfile.example             <- Ollama deployment config (/no_think + mirostat) — register directly
  scripts/train_lora.py         <- LoRA SFT training (completion-only masking + timing.json)
  scripts/eval_persona.py       <- Base vs. tuned before/after evaluation
  scripts/merge_and_export.py   <- Merge adapter -> GGUF conversion input
  data/deadpool_ko.jsonl        <- Example dataset, 80 entries (public-safe)
  data/deadpool_persona.md      <- Example character card
```
