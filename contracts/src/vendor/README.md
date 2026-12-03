# Vendored code (reused, not written during the hackathon)

Copied from Raouf's private repo `lw-platform` (`contracts/src/`, commit 2e698cb, 2026-10-10), author Raouf. MIT.

| File | Origin | Changes here |
|---|---|---|
| `LiquidatorBase.sol` | `lw-platform/contracts/src/LiquidatorBase.sol` | `_sweep` made `virtual` so the rescue contract can return unsold collateral to the borrower instead of the owner (see git history) |
| `MorphoLiquidator.sol` | `lw-platform/contracts/src/MorphoLiquidator.sol` | none; it plays the outside liquidator in the demo |
