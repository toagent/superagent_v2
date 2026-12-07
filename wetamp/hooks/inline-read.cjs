'use strict';
const { spawnSync } = require('node:child_process');

// The child parses source received on stdin. It never imports or executes that source.
const PYTHON_CHECK = String.raw`
import ast
import re
import sys

modules = {'json', 'sys', 'subprocess'}
calls = {'print', 'len', 'str', 'json.loads', 'json.dumps', 'json.load',
         'sys.stdin.read', 'sys.stdin.readline'}
child_calls = {'subprocess.check_output', 'subprocess.run'}
keywords = {'indent', 'ensure_ascii', 'sort_keys', 'default', 'timeout', 'text',
            'encoding', 'capture_output', 'check'}
reserved = modules | calls | {'True', 'False', 'None'}
locals = set()

def path(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return path(node.value) + '.' + node.attr
    return ''

def operand(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ''

def child(node):
    if not isinstance(node, (ast.List, ast.Tuple)):
        return False
    args = [operand(arg) for arg in node.elts]
    if not all(args):
        return False
    if args[:2] in (['curl', '-q'], ['curl', '--disable']):
        return (len(args) >= 3 and re.fullmatch(r'https?://[^\s]+', args[-1]) and
                all(re.fullmatch(r'-[sfSIL]+|--silent|--fail|--show-error|--head|--location', a)
                    for a in args[2:-1]))
    return (args[:2] == ['orca', 'agent'] and len(args) >= 3 and args[2] in ('show', 'list') and
            all(a == '--json' or re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]*', a)
                for a in args[3:]))

def expression(node):
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.Name):
        return node.id in locals or node.id == 'str'
    if isinstance(node, ast.Attribute):
        return (path(node) in {'sys.stdin', 'subprocess.PIPE', 'subprocess.DEVNULL'} or
                node.attr in {'stdout', 'returncode'} and expression(node.value))
    if isinstance(node, (ast.List, ast.Tuple, ast.Dict, ast.Subscript, ast.Slice)):
        return all(isinstance(x, ast.Load) or expression(x) for x in ast.iter_child_nodes(node))
    if isinstance(node, ast.Call):
        fn = path(node.func)
        if not all(k.arg in keywords and expression(k.value) for k in node.keywords):
            return False
        if fn in child_calls:
            return len(node.args) == 1 and child(node.args[0])
        if fn == 'json.load':
            return len(node.args) == 1 and path(node.args[0]) == 'sys.stdin'
        if fn in calls:
            return all(expression(x) for x in node.args)
        if isinstance(node.func, ast.Attribute) and node.func.attr in {'get', 'strip', 'decode'}:
            return expression(node.func.value) and all(expression(x) for x in node.args)
    return False

def statement(node):
    if isinstance(node, ast.Import):
        return all(a.name in modules and a.asname is None for a in node.names)
    if isinstance(node, ast.Expr):
        return expression(node.value)
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        target = node.targets[0]
        if isinstance(target, ast.Name) and target.id not in reserved and expression(node.value):
            locals.add(target.id)
            return True
    return False

try:
    body = ast.parse(sys.stdin.read()).body
    sys.exit(0 if body and all(statement(n) for n in body) else 1)
except (SyntaxError, ValueError, RecursionError):
    sys.exit(1)
`;

const httpUrl = value => /^https?:\/\/\S+$/.test(value);
const HTTP_MODULES = new Set(['http', 'https', 'node:http', 'node:https']);
const JS_GLOBALS = new Set(['console', 'JSON', 'fetch', 'require']);

function nodeRead(source) {
  const ts = require('typescript');
  const file = ts.createSourceFile('inline.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  let locals = new Map();
  const property = node => ts.isPropertyAccessExpression(node) ? node.name.text : '';
  const dotted = node => ts.isIdentifier(node) ? node.text :
    property(node) ? `${dotted(node.expression)}.${property(node)}` : '';
  const string = node => node && ts.isStringLiteral(node) ? node.text : '';
  const requiredModule = node => ts.isCallExpression(node) && dotted(node.expression) === 'require' &&
    node.arguments.length === 1 ? string(node.arguments[0]) : '';
  function callback(node) {
    if (!node || !(ts.isArrowFunction(node) || ts.isFunctionExpression(node)) ||
        node.name || node.parameters.some(p =>
          !ts.isIdentifier(p.name) || p.initializer || JS_GLOBALS.has(p.name.text))) return false;
    const outer = locals;
    locals = new Map(outer);
    for (const p of node.parameters) locals.set(p.name.text, 'data');
    const valid = ts.isBlock(node.body) ? node.body.statements.every(statement) : value(node.body);
    locals = outer;
    return valid;
  }
  const head = ([url, opts]) => httpUrl(string(url)) && opts && ts.isObjectLiteralExpression(opts) &&
    opts.properties.length === 1 && ts.isPropertyAssignment(opts.properties[0]) &&
    ['method', '"method"', "'method'"].includes(opts.properties[0].name.getText(file)) &&
    string(opts.properties[0].initializer) === 'HEAD';
  const binding = node => ts.isIdentifier(node) ? locals.get(node.text) : undefined;
  function request(node) {
    if (!ts.isCallExpression(node) || property(node.expression) !== 'request') return false;
    const module = node.expression.expression;
    const args = node.arguments;
    return (binding(module) === 'http' || HTTP_MODULES.has(requiredModule(module))) &&
      head(args) && (args.length === 2 || (args.length === 3 && callback(args[2])));
  }
  function call(node) {
    const fn = node.expression;
    const args = node.arguments;
    const name = dotted(fn);
    if (['console.log', 'console.error', 'JSON.parse', 'JSON.stringify'].includes(name))
      return args.every(value);
    if (name === 'fetch') return args.length === 2 && head(args);
    if (!ts.isPropertyAccessExpression(fn)) return false;
    const receiver = fn.expression;
    if (property(fn) === 'readFileSync' && ['fs', 'node:fs'].includes(requiredModule(receiver)))
      return args.length === 2 && ts.isNumericLiteral(args[0]) && args[0].text === '0' &&
        ['utf8', 'utf-8'].includes(string(args[1]));
    if (property(fn) === 'then' && ts.isCallExpression(receiver) && dotted(receiver.expression) === 'fetch')
      return call(receiver) && args.length === 1 && callback(args[0]);
    if (property(fn) === 'end') return args.length === 0 &&
      (binding(receiver) === 'request' || request(receiver));
    if (property(fn) === 'on') return binding(receiver) === 'request' &&
      args.length === 2 && ['error', 'response'].includes(string(args[0])) && callback(args[1]);
    return false;
  }
  function value(node) {
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) ||
        [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(node.kind))
      return true;
    if (ts.isIdentifier(node)) return binding(node) === 'data';
    if (ts.isPropertyAccessExpression(node)) return value(node.expression);
    if (ts.isParenthesizedExpression(node)) return value(node.expression);
    return ts.isCallExpression(node) && call(node);
  }
  function statement(node) {
    if (ts.isExpressionStatement(node)) return value(node.expression);
    if (!ts.isVariableStatement(node) || !(node.declarationList.flags & ts.NodeFlags.Const))
      return false;
    return node.declarationList.declarations.every(({ name, initializer }) => {
      if (!ts.isIdentifier(name) || JS_GLOBALS.has(name.text) || !initializer) return false;
      const type = HTTP_MODULES.has(requiredModule(initializer)) ? 'http' :
        request(initializer) ? 'request' : value(initializer) ? 'data' : null;
      if (!type) return false;
      locals.set(name.text, type);
      return true;
    });
  }
  return Boolean(!file.parseDiagnostics.length && file.statements.length && file.statements.every(statement));
}

function inlineRead(name, args) {
  const [flag, source] = args;
  if (args.length !== 2 || !source?.trim() || source.length > 16384) return false;
  try {
    if (name === 'node' && ['-e', '--eval'].includes(flag)) return nodeRead(source);
    if (['python', 'python3'].includes(name) && flag === '-c')
      return spawnSync('python3', ['-I', '-S', '-c', PYTHON_CHECK], {
        input: source, stdio: ['pipe', 'ignore', 'ignore'], timeout: 1000,
      }).status === 0;
  } catch {
    // Missing parser and unsupported syntax leave the existing denial in place.
  }
  return false;
}

module.exports = { inlineRead };
