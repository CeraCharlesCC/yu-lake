# yu-lake / ゆの池

入力したテキストから魚群を生成して表示するアクアリウムノートです。Cloudflare Workerを設定すると、同じルームに接続したブラウザ間で魚群を共有できます。

## このプロジェクトについて

- フロントエンドは `site/` にある静的ファイルです。ビルド工程はありません。
- 魚群の状態は Cloudflare Worker が共有します。魚の位置や動きは各ブラウザで描画します。
- 入力したテキストは接続中のブラウザに一時的に共有されますが、保存しません。魚群の情報だけを保存し、通常の魚群は寿命が来ると削除します。すべての魚群の起点となる1匹だけは、池に残り続けます。

## ローカルで動かす

### 画面だけ確認する

プロジェクトのルートで実行します。

```sh
python3 -m http.server 4173 --directory site
```

`http://localhost:4173` を開いてください。初期設定ではサーバーに接続せず、画面だけを表示します。魚群を共有するには、次の手順も行います。

### 魚群を同期する

上のHTTPサーバーは起動したまま、別のターミナルでWorkerを起動します。

```sh
cd worker
npm ci
npm run dev
```

`site/config.js` の接続先をローカルWorkerに変更し、ブラウザを再読み込みします。

```js
window.YU_LAKE_CONFIG = Object.freeze({
  signalUrl: "http://127.0.0.1:8787",
  room: "global"
});
```

別のタブや端末でも同じURLを開くと、同じルームに接続できます。

## 動作環境

このアプリの描画には **HTML-in-Canvas** が必要です。未対応のブラウザでは起動しません。対応状況は [Chrome Developers](https://developer.chrome.com/blog/html-in-canvas) と [HTML-in-Canvasの仕様](https://github.com/WICG/html-in-canvas) を確認してください。

## クレジット

SCP-132-JP「紙魚入る」（locker）に着想を得た非公式ファン作品です。原作の文章・画像は使用していません。SCP由来の要素は [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) に従います。詳しくは [CREDITS.md](./CREDITS.md) を参照してください。
