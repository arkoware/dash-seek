// SPDX-License-Identifier: GPL-3.0-or-later

// A small, safe arithmetic evaluator (no eval). Pure JavaScript.
//
// Supports + - * / % ^ and **, parentheses, unary minus, postfix percent
// ("200 * 15%"), "x% of y", hex/binary literals, constants and functions.

const CONSTANTS = {
    pi: Math.PI,
    tau: Math.PI * 2,
    e: Math.E,
};

const FUNCTIONS = {
    sqrt: Math.sqrt,
    cbrt: Math.cbrt,
    abs: Math.abs,
    round: Math.round,
    floor: Math.floor,
    ceil: Math.ceil,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    ln: Math.log,
    log: Math.log10,
    log2: Math.log2,
    exp: Math.exp,
};

const MAX_LENGTH = 200;

function tokenize(input) {
    const tokens = [];
    let i = 0;

    while (i < input.length) {
        const ch = input[i];

        if (ch === ' ' || ch === '\t') {
            i++;
            continue;
        }

        if ((ch >= '0' && ch <= '9') || ch === '.') {
            const rest = input.slice(i);
            const match =
                /^0x[0-9a-f]+/i.exec(rest) ??
                /^0b[01]+/i.exec(rest) ??
                /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(rest);
            if (!match)
                return null;
            const value = Number(match[0]);
            if (Number.isNaN(value))
                return null;
            tokens.push({type: 'num', value});
            i += match[0].length;
            continue;
        }

        if (/[a-z]/i.test(ch)) {
            const match = /^[a-z][a-z0-9]*/i.exec(input.slice(i));
            tokens.push({type: 'id', value: match[0].toLowerCase()});
            i += match[0].length;
            continue;
        }

        if (ch === '*' && input[i + 1] === '*') {
            tokens.push({type: 'op', value: '^'});
            i += 2;
            continue;
        }

        if ('+-*/%^()'.includes(ch)) {
            tokens.push({type: 'op', value: ch});
            i++;
            continue;
        }

        // Typographic operators, as pasted from documents.
        if (ch === '×' || ch === '·') {
            tokens.push({type: 'op', value: '*'});
            i++;
            continue;
        }
        if (ch === '÷') {
            tokens.push({type: 'op', value: '/'});
            i++;
            continue;
        }
        if (ch === '−') {
            tokens.push({type: 'op', value: '-'});
            i++;
            continue;
        }

        return null;
    }

    return tokens;
}

class Parser {
    constructor(tokens) {
        this._tokens = tokens;
        this._pos = 0;
        this.operations = 0;
    }

    get done() {
        return this._pos >= this._tokens.length;
    }

    _peek() {
        return this._tokens[this._pos];
    }

    _isOp(value) {
        const token = this._peek();
        return token?.type === 'op' && token.value === value;
    }

    _isId(value) {
        const token = this._peek();
        return token?.type === 'id' && token.value === value;
    }

    _startsOperand() {
        const token = this._peek();
        if (!token)
            return false;
        return token.type === 'num' || token.type === 'id' ||
            (token.type === 'op' && token.value === '(');
    }

    expression() {
        let left = this.term();
        while (this._isOp('+') || this._isOp('-')) {
            const op = this._tokens[this._pos++].value;
            const right = this.term();
            left = op === '+' ? left + right : left - right;
            this.operations++;
        }
        return left;
    }

    term() {
        let left = this.unary();
        for (;;) {
            if (this._isOp('*')) {
                this._pos++;
                left *= this.unary();
            } else if (this._isOp('/')) {
                this._pos++;
                left /= this.unary();
            } else if (this._isOp('%')) {
                // Reached only when % is followed by an operand: modulo.
                this._pos++;
                left %= this.unary();
            } else if (this._isId('of')) {
                this._pos++;
                left *= this.unary();
            } else {
                break;
            }
            this.operations++;
        }
        return left;
    }

    unary() {
        if (this._isOp('-')) {
            this._pos++;
            return -this.unary();
        }
        if (this._isOp('+')) {
            this._pos++;
            return this.unary();
        }
        return this.power();
    }

    power() {
        const base = this.postfix();
        if (this._isOp('^')) {
            this._pos++;
            this.operations++;
            // Right associative, and binds tighter than unary minus on the left.
            return Math.pow(base, this.unary());
        }
        return base;
    }

    postfix() {
        let value = this.primary();
        while (this._isOp('%')) {
            // "15%" is a percentage unless something to take the modulo by follows.
            const saved = this._pos;
            this._pos++;
            if (this._startsOperand() && !this._isId('of')) {
                this._pos = saved;
                break;
            }
            value /= 100;
            this.operations++;
        }
        return value;
    }

    primary() {
        const token = this._tokens[this._pos++];
        if (!token)
            throw new Error('unexpected end');

        if (token.type === 'num')
            return token.value;

        if (token.type === 'id') {
            if (Object.hasOwn(FUNCTIONS, token.value)) {
                if (!this._isOp('('))
                    throw new Error('function needs parentheses');
                this._pos++;
                const argument = this.expression();
                this._expectClose();
                this.operations++;
                return FUNCTIONS[token.value](argument);
            }
            if (Object.hasOwn(CONSTANTS, token.value))
                return CONSTANTS[token.value];
            throw new Error(`unknown name ${token.value}`);
        }

        if (token.value === '(') {
            const value = this.expression();
            this._expectClose();
            return value;
        }

        throw new Error(`unexpected ${token.value}`);
    }

    _expectClose() {
        if (!this._isOp(')'))
            throw new Error('missing )');
        this._pos++;
    }
}

/**
 * @param {number} value
 * @returns {string}
 */
export function formatNumber(value) {
    if (Object.is(value, -0))
        value = 0;
    if (Number.isInteger(value) && Math.abs(value) < 1e15)
        return value.toString();

    const abs = Math.abs(value);
    if (abs !== 0 && (abs >= 1e15 || abs < 1e-7))
        return value.toExponential(8).replace(/\.?0+e/, 'e');

    return Number(value.toPrecision(12)).toString();
}

/**
 * Evaluates `input` if it is an arithmetic expression that actually computes
 * something. A bare number or a word returns null, so ordinary searches never
 * turn into calculator results.
 *
 * @param {string} input
 * @returns {{value: number, text: string} | null}
 */
export function evaluate(input) {
    if (!input || input.length > MAX_LENGTH || !/[0-9]|pi|tau/i.test(input))
        return null;

    const expression = input.trim().replace(/=\s*$/, '');
    const tokens = tokenize(expression);
    if (!tokens || tokens.length < 2)
        return null;

    try {
        const parser = new Parser(tokens);
        const value = parser.expression();
        if (!parser.done || parser.operations === 0 || !Number.isFinite(value))
            return null;
        return {value, text: formatNumber(value)};
    } catch {
        return null;
    }
}
