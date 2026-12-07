// Googleログインと戦績（レーティング）に使う Firebase の設定。
//
// 設定方法（README の「Googleログインと戦績」も参照）:
//   1. https://console.firebase.google.com/ でプロジェクトを作成
//   2. 「Authentication」→「Sign-in method」で Google を有効にし、
//      「Settings」→「承認済みドメイン」に GitHub Pages のドメイン（例: yuk1siro.github.io）を追加
//   3. 「Firestore Database」を作成し、「ルール」にリポジトリの firestore.rules の内容を貼って公開
//   4. 「プロジェクトの設定」→「マイアプリ」でウェブアプリを追加し、表示された firebaseConfig を下に貼る
//
// ここに書く値は公開されても問題ない識別子です（守りは firestore.rules で行います）。
// null にすると、ログインは表示されず、戦績はこの端末だけに記録されます。
export const firebaseConfig = {
  apiKey: 'AIzaSyBq8P18Iv3k_9Kb7LhaUpYa6a5mk90b3to',
  authDomain: 'yonin-shogi-81b75.firebaseapp.com',
  projectId: 'yonin-shogi-81b75',
  storageBucket: 'yonin-shogi-81b75.firebasestorage.app',
  messagingSenderId: '548668037050',
  appId: '1:548668037050:web:db8ac54f3ad304b59f6f83',
};
