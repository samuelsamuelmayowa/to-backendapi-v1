'use strict';
// Runs the backend's small subset of the Supabase client against disposable
// PostgreSQL as service_role, so table grants, checks and RPCs are the real ones.
// It is a test adapter: PostgREST itself and its schema cache are not exercised.
const { Pool, types } = require('pg');

const parsers = new Map([
  [types.builtins.TIMESTAMPTZ, value => new Date(value).toISOString()],
  [types.builtins.NUMERIC, Number],
  [types.builtins.INT8, Number],
]);
const typed = { getTypeParser: (oid, format) => parsers.get(oid) ?? types.getTypeParser(oid, format) };
const name = value => {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('Unexpected identifier ' + value);
  return '"' + value + '"';
};

function createPgSupabase(config) {
  // Connections are kept open: on a busy machine a new one can take seconds.
  const pool = new Pool({ ...config, connectionTimeoutMillis: 30000, idleTimeoutMillis: 0, max: 6, options: '-c role=service_role', types: typed });
  const run = async (text, values) => {
    try { return { data: (await pool.query(text, values)).rows, error: null }; }
    catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
  };
  // Mirrors supabase-js: awaiting the builder runs it, and abortSignal chains.
  const deferred = execute => ({
    abortSignal() { return this; },
    then(resolve, reject) { return execute().then(resolve, reject); },
  });

  function from(table) {
    const values = [], where = [];
    let fields = '*', options = {}, mode = 'select', input, single = null, order = '', limit = '';
    const bind = value => '$' + values.push(value);
    const compare = operator => function (column, value) { where.push(`${name(column)} ${operator} ${bind(value)}`); return this; };
    return {
      select(list = '*', opts = {}) { fields = list === '*' ? '*' : list.split(',').map(item => name(item.trim())).join(','); options = opts; return this; },
      eq: compare('='), gte: compare('>='), gt: compare('>'), lte: compare('<='), lt: compare('<'),
      is(column, value) { if (value !== null) throw new Error('Only null is supported'); where.push(name(column) + ' is null'); return this; },
      not(column, operator, value) { if (operator !== 'is' || value !== null) throw new Error('Unsupported filter'); where.push(name(column) + ' is not null'); return this; },
      order(column, { ascending = true } = {}) { order += (order ? ',' : ' order by ') + name(column) + (ascending ? '' : ' desc'); return this; },
      range(from, to) { limit = ` limit ${Number(to) - Number(from) + 1} offset ${Number(from)}`; return this; },
      limit(count) { limit = ' limit ' + Number(count); return this; },
      insert(row) { mode = 'insert'; input = row; return this; },
      update(row) { mode = 'update'; input = row; return this; },
      single() { single = 'one'; return this; },
      maybeSingle() { single = 'maybe'; return this; },
      ...deferred(async () => {
        const target = 'public.' + name(table);
        const filters = where.length ? ' where ' + where.join(' and ') : '';
        let count = null;
        if (mode === 'select' && options.count) {
          const counted = await run(`select count(*) count from ${target}${filters}`, values);
          if (counted.error) return counted;
          count = counted.data[0].count;
          if (options.head) return { data: null, count, error: null };
        }
        let text;
        if (mode === 'insert') {
          const columns = Object.keys(input);
          text = `insert into ${target}(${columns.map(name).join(',')}) values(${columns.map(key => bind(input[key])).join(',')}) returning ${fields}`;
        } else if (mode === 'update') {
          text = `update ${target} set ${Object.keys(input).map(key => name(key) + '=' + bind(input[key])).join(',')}${filters} returning ${fields}`;
        } else text = `select ${fields} from ${target}${filters}${order}${limit}`;
        const result = await run(text, values);
        if (result.error) return result;
        if (!single) return { ...result, count };
        if (single === 'one' && result.data.length !== 1) return { data: null, error: { code: 'PGRST116' } };
        return { data: result.data[0] ?? null, error: null };
      }),
    };
  }

  function rpc(fn, args = {}) {
    return deferred(async () => {
      const keys = Object.keys(args);
      const values = keys.map(key => args[key] !== null && typeof args[key] === 'object' ? JSON.stringify(args[key]) : args[key]);
      const result = await run(`select public.${name(fn)}(${keys.map((key, i) => `${name(key)} => $${i + 1}`).join(',')}) result`, values);
      return result.error ? result : { data: result.data[0].result, error: null };
    });
  }

  return { from, rpc, close: () => pool.end() };
}

module.exports = { createPgSupabase };
