# yu-lake / ゆの池

[ゆの池](https://ceracharlescc.github.io/yu-lake/) は、文章を餌にして魚を育てるアクアリウムノートです。

魚群はルーム内で共有され、各ブラウザは共通の時刻と魚群 ID から同じ遊泳経路を描きます。捕食演出は一時的に共有し、途中参加したブラウザも演出の終了後には同じ遊泳経路に合流します。餌の文章は接続中のブラウザに一時的に共有されますが、保存しません。魚群には寿命があり、最初の一匹だけが池に残り続けます。

描画には [HTML-in-Canvas](https://github.com/WICG/html-in-canvas) 対応ブラウザが必要です。

## ローカル開発

フロントエンド (`site/`) はビルド不要です。

```sh
python3 -m http.server 4173 --directory site
```

同期サーバーは別のターミナルで起動します。

```sh
cd worker
npm ci
npm run dev -- --var ALLOWED_ORIGINS:http://localhost:4173
```

`site/config.js` の `signalUrl` を `http://localhost:8787` に変更し、`http://localhost:4173` を開いてください。接続せずに表示だけ確認する場合は `signalUrl` を空にします。

接続できるルームは Worker の `ALLOWED_ROOMS`（デプロイ時の変数、カンマ区切りの完全一致）で指定します。未設定時は `global` のみです。餌やりは接続ごとではなくルーム全体で制限し、接続し直しても上限を回避できないようにしています。

## クレジット

SCP-132-JP「紙魚入る」（locker）に着想を得た非公式ファン作品です。詳細は [CREDITS.md](./CREDITS.md) を参照してください。
