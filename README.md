# karakuri-harness

**Agentic SDLC 基盤** — Google Antigravity（Remote Agents / Desktop）および OpenAI Codex 向けの自律開発ハーネス（`/ship`）の単一正本（Single Source of Truth）リポジトリです。

## 設計原則：Core / Overlay 2層分離 + Vendored Sync

Remote Agent VM や CI 環境で **Node.js 22+ 標準ライブラリのみで即座に動作**（ゼロ依存・`npm install` 不要・Submodule 不要）しつつ、複数リポジトリ間での分岐ドリフトや境界改ざんを防止するために、ハーネスを **2層に物理分離** しています。

### 1. Core 層（全リポジトリ共通・直接編集禁止）
`core/` 配下のファイルが各下流リポジトリへ 1:1 でコピー（Vendor）され、`.agents/karakuri.lock.json` に SHA-256 が記録されます。

- `.agents/skills/ship/` — `/ship` オーケストレーター本体（`SKILL.md`、ステートマシン `state.mjs`、境界ロック `guard-boundaries.mjs` / `check-staged-boundaries.mjs`、コマンドガード `guard-commands.mjs`、Codex PR ゲート `wait-pr-gates.mjs`、セッション/停止フック、Dynamic Workflow `build_and_verify.py`）
- `.agents/hooks.json` — `SessionStart` / `PreToolUse` / `PostToolUse` / `Stop` フック配線
- `.agents/agents/*.md` — 汎用化された 6 つのサブエージェント（`ship-recon`, `ship-architect`, `oracle-test-author`, `ship-implementer`, `ship-verifier`, `ship-reviewer`）
- `scripts/guards/` — 共通ガード `core-guards.mjs`、プラグインランナー `run-all-guards.mjs`、オラクルランナー `run-oracle-tests.mjs`、LogSage CI ログ圧縮 `ci-log-compressor.mjs`
- `.githooks/pre-commit` & `scripts/install-git-hooks.sh` — ステージ済み境界チェック＋高速ガード＋構文チェック

### 2. Overlay 層（リポジトリ固有の拡張面）
各リポジトリで保守・拡張するのは以下の固有設定・プラグインだけです。

1. `AGENTS.md` — リポジトリマップ・ハード境界・検証コマンド・Codex レビュー規約（90行以内推奨）
2. `.agents/ship.config.json` (Schema v3) — 境界パターン、`commandGuards`、`layers`（Wave 1/2）、`oracleTesting`、`codexReview`、`verification` コマンド
3. `.agents/rules/*.md` — ドメイン固有の設計不変条件・チェックリスト（`ship-architect` / `ship-implementer` / `ship-reviewer` が動的ロード）
4. `.agents/agent-overlays/<name>.md`（任意・Composable Agent Overlays）— リポジトリ固有の必須チェックリストを保持する場合、`karakuri sync` が Core の `.agents/agents/<name>.md` 末尾へ自動合成し、`karakuri.lock.json` に両方の SHA-256 を記録します
5. `scripts/guards/repo-guards.mjs` — `runRepoGuards(ctx)` を export するリポジトリ固有ガードプラグイン

---

## `/ship` 状態遷移パイプライン

```text
S0_RECON -> S1_AUTO_GRILL (0..20問, 明瞭なら自動スキップ)
         -> S2_CONTRACT_LOCK (唯一の人間承認ゲート)
         -> S3a_ORACLE_TEST_GEN (Clean-Room別エージェントによるE2E/契約テスト作成 + Red確認 + ロック)
         -> S3b_IMPL_WORKFLOW (排他的ファイル所有で並列実装 -> 直列検証 -> Pre-PR Reviewer)
         -> S4_LOCAL_CODEX_REVIEW (任意・PCローカルのみ)
         -> S5_PR_CI_HEAL_LOOP (PR作成 + GitHub Actions & Codex App ゲート監視 + Cross-Pass Sweep)
         -> S6_AUTO_MERGE_AND_DEPLOY -> S7_POST_DEPLOY_VERIFY -> S8_HARNESS_LEARN -> DONE
```

---

## CLI (`bin/karakuri.mjs`) の使い方

Node.js 22+ があれば依存インストール不要で実行できます。

```bash
# 新規リポジトリへ導入（Core コピー + karakuri.lock.json 生成 + Overlay 雛形生成）
node /path/to/karakuri-harness/bin/karakuri.mjs init \
  --target /path/to/repo \
  --name MyProject \
  --repo koduki/my-project \
  --source-ref v0.2.1

# 既存リポジトリの Core を最新化（Overlay は保持し、agent-overlays を自動合成・reusable-*@ref を自動更新）
node /path/to/karakuri-harness/bin/karakuri.mjs sync --target /path/to/repo --source-ref v0.2.1

# ドリフト事前確認（dry-run）
node /path/to/karakuri-harness/bin/karakuri.mjs sync --target /path/to/repo --check

# 下流リポジトリ内の Core 改ざん・ロック整合性を検証
node /path/to/karakuri-harness/bin/karakuri.mjs verify --target /path/to/repo --strict-upstream

# 導入状態と Overlay の確認
node /path/to/karakuri-harness/bin/karakuri.mjs status --target /path/to/repo
```

---

## GitHub Actions Reusable Workflows & 自動 Sync PR

### 下流リポジトリでの CI / Triage 利用
下流リポジトリの `.github/workflows/harness-and-triage.yml` から Reusable Workflow を呼び出すだけで共通ガードと LogSage トリアージが有効になります（`karakuri.mjs sync` 実行時に `@ref` も自動更新されます）。

```yaml
jobs:
  harness:
    uses: koduki/karakuri-harness/.github/workflows/reusable-harness.yml@v0.2.1
```

### Release 時の自動 Sync PR 配信
`.github/workflows/sync-downstream.yml` は GitHub Release 公開時（または手動実行時）に `downstream.json` に登録された各リポジトリへ `karakuri.mjs sync` を適用し、`chore/karakuri-sync-<ref>` ブランチの PR を自動作成・更新します。

- 必要な Secret: `KARAKURI_SYNC_TOKEN`（下流リポジトリへの `contents: write` と `pull-requests: write` 権限を持つ PAT / GitHub App トークン）

---

## テスト

```bash
node --test tests/karakuri-harness.test.cjs
```
