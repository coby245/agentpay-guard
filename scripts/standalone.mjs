import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const read = file => readFileSync(new URL('../live/' + file, import.meta.url));
const embed = file => 'data:text/javascript;base64,' + read(file).toString('base64');
const page = read('index.html').toString()
  .replace('src="stellar-sdk.min.js"', 'src="' + embed('stellar-sdk.min.js') + '"')
  .replace("import('./compare.mjs')", "import('" + embed('compare.mjs') + "')")
  .replace('</body>', '<!-- Bundled browser SDK license notices:\n' +
    read('stellar-sdk.min.js.LICENSE.txt').toString().replaceAll('-->', '-- >') + '\n-->\n</body>');
const file = resolve(process.argv[2] || 'AgentPay-Guard-v6.1.html');
writeFileSync(file, page, { flag: 'wx' });
console.log(file);
