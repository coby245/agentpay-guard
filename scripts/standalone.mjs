import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const asset = file => new URL('../live/' + file, import.meta.url);
const read = file => readFileSync(asset(file));
const embed = file => 'data:text/javascript;base64,' + read(file).toString('base64');
const moduleImport = /\bimport\s*\(\s*(['"])\.\/(compare\.mjs|chaos\.mjs|judge-cockpit\.mjs)\1\s*\)/g;

const projectLicense = () => readFileSync(new URL('../LICENSE', import.meta.url), 'utf8');

export function writeStandalone(output = 'AgentPay-Guard-v6.6.html') {
  const escapeComment = text => text.replaceAll('-->', '-- >');
  const page = read('index.html').toString()
    .replace('src="stellar-sdk.min.js"', 'src="' + embed('stellar-sdk.min.js') + '"')
    .replace(moduleImport, (_, _quote, file) => "import('" + embed(file) + "')")
    .replace('</body>', '<!-- AgentPay Guard license:\n' + escapeComment(projectLicense()) +
      '\n-->\n<!-- Bundled browser SDK license notices:\n' +
      escapeComment(read('stellar-sdk.min.js.LICENSE.txt').toString()) + '\n-->\n</body>');
  const file = resolve(output);
  writeFileSync(file, page, { flag: 'wx' });
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(writeStandalone(process.argv[2]));
}
