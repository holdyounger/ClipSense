; ClipSense NSIS 自定义安装脚本（electron-builder include）
;
; 2026-12-02：不再自动启动新版本——是否升级、何时启动完全交给用户决定。
; 历史：原 customInstall 宏在静默模式（/S）装完后 Exec 拉起新版本；现改为
;   交互式安装向导（updater.ts 已去掉 /S），向导末尾有「运行 ClipSense」勾选项，
;   由用户自己决定是否立即启动，故此处不再需要任何自动启动逻辑。
; 保留空的 customInstall 宏作为 electron-builder 挂载点（build.nsis.include），
; 便于将来如需安装期定制有明确入口；当前无副作用。

!macro customInstall
  ; 有意留空：装后不自动启动，交由用户在交互向导中决定。
!macroend
