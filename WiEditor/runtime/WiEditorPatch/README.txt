WiEditorPatch - applies wi_patch.json (WiEditor patch v2) to the game's DataTables in memory at startup.
Nothing is written to game files; restart the game to undo.

- Put your exported wi_patch.json in this folder (Mods/WiEditorPatch/wi_patch.json).
- Loaded through UE4SS (ue4ss\Mods\mods.txt: "WiEditorPatch : 1").
- Results and any skipped fields are logged to Win64\ue4ss\UE4SS.log (lines starting with [WiEditorPatch]).
- Original implementation for the Wicked Island modding project; runtime API rules: FindRow/AddRow take
  plain string row names, FName fields need FName(...), FText fields need FText(...).
