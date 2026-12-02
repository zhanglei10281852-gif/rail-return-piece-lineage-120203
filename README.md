# 双向滑轨扫描的坐标折返与已截件交割

虚拟木条。实体区间半开。pass 的 direction=out 与 back 使用各自 carriage 的 offset；反向情况下先按长度翻转局部坐标。cut 是设备实截反馈，take 是收件。plans 只有申请。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
