// SPDX-License-Identifier: GPL-3.0-or-later

// Run with: gjs -m tests/unit.js
// Covers the pure-JavaScript parts: matching and the calculator.

import {normalize, matchScore, scoreFields} from '../lib/fuzzy.js';
import {evaluate, formatNumber} from '../lib/calculator.js';

let failures = 0;
let count = 0;

function check(name, condition) {
    count++;
    if (!condition) {
        failures++;
        printerr(`FAIL  ${name}`);
    }
}

function calc(input) {
    return evaluate(input)?.text ?? null;
}

// ---- normalize
check('normalize lower-cases', normalize('FireFox') === 'firefox');
check('normalize strips diacritics', normalize('Čaj Šećer Žaba') === 'caj secer zaba');
check('normalize handles đ', normalize('Đorđe') === 'dorde');
check('normalize empty', normalize(null) === '');

// ---- matchScore ordering
const exact = matchScore('files', 'files');
const prefix = matchScore('fi', 'files');
const word = matchScore('code', 'visual studio code');
const middle = matchScore('ire', 'firefox');
const initials = matchScore('vsc', 'visual studio code');
const scattered = matchScore('frfx', 'firefox');

check('exact is best', exact === 1000);
check('prefix beats word start', prefix > word);
check('word start beats mid-word', word > middle);
check('initials match', initials > 0);
check('initials beat scattered letters', initials > scattered);
check('scattered letters match', scattered > 0);
check('scattered below substring', scattered < middle);
check('no match is zero', matchScore('xyz', 'firefox') === 0);
check('subsequence needs a word start', matchScore('irf', 'firefox') === 0);
check('fuzzy can be disabled', matchScore('frfx', 'firefox', false) === 0);
check('shorter target ranks higher',
    matchScore('te', 'text') > matchScore('te', 'terminal emulator'));
check('single char prefix', matchScore('f', 'firefox') > 0);
check('short query ignores mid-word hits', matchScore('x', 'firefox') === 0);
check('two letters mid-word is noise', matchScore('fi', 'libreoffice') === 0);
check('three letters mid-word match', matchScore('ffi', 'libreoffice') > 0);

// ---- scoreFields
const firefox = [
    {text: 'firefox', weight: 1, fuzzy: true},
    {text: 'web browser internet', weight: 0.65, fuzzy: false},
];
check('field: name match', scoreFields('fire', firefox) > 800);
check('field: keyword match is weaker',
    scoreFields('browser', firefox) < scoreFields('fire', firefox));
check('field: keyword match exists', scoreFields('browser', firefox) > 0);
check('field: all words must match', scoreFields('fire zzz', firefox) === 0);
check('field: words across fields', scoreFields('fire web', firefox) > 0);
check('field: empty query', scoreFields('', firefox) === 0);
const office = [
    {text: 'libreoffice calc', weight: 1, fuzzy: true},
    {text: 'perform scientific calculations', weight: 0.4, fuzzy: false, wordsOnly: true},
];
check('field: description needs a word start', scoreFields('ntific', office) === 0);
check('field: description word start matches', scoreFields('scien', office) > 0);

// ---- calculator
check('calc add', calc('1+1') === '2');
check('calc precedence', calc('2 + 3 * 4') === '14');
check('calc parentheses', calc('(2 + 3) * 4') === '20');
check('calc float noise removed', calc('0.1 + 0.2') === '0.3');
check('calc division', calc('10 / 4') === '2.5');
check('calc power right assoc', calc('2^3^2') === '512');
check('calc ** power', calc('2**10') === '1024');
check('calc unary minus and power', calc('-2^2') === '-4');
check('calc negative exponent', calc('2^-1') === '0.5');
check('calc modulo', calc('10 % 3') === '1');
check('calc percent', calc('200 * 15%') === '30');
check('calc percent of', calc('20% of 150') === '30');
check('calc function', calc('sqrt(16) + 1') === '5');
check('calc constant', calc('2 * pi').startsWith('6.28318530718'));
check('calc hex', calc('0xff + 1') === '256');
check('calc trailing equals', calc('3*3=') === '9');
check('calc unicode operators', calc('6 × 7') === '42');
check('calc scientific', calc('1e3 * 2') === '2000');

check('calc ignores bare number', calc('42') === null);
check('calc ignores words', calc('firefox') === null);
check('calc ignores word with digit', calc('7zip') === null);
check('calc ignores trailing junk', calc('3d') === null);
check('calc ignores division by zero', calc('1/0') === null);
check('calc ignores unbalanced', calc('(1+2') === null);
check('calc ignores dangling operator', calc('1+') === null);
check('calc ignores unknown function', calc('foo(2)') === null);
check('calc ignores empty', calc('') === null);
check('calc ignores huge input', calc('1+'.repeat(200) + '1') === null);

check('format integer', formatNumber(1234567) === '1234567');
check('format negative zero', formatNumber(-0) === '0');
check('format large', formatNumber(1e21).includes('e+21'));

if (failures > 0) {
    printerr(`${failures} of ${count} checks failed`);
    imports.system.exit(1);
}
print(`${count} checks passed`);
