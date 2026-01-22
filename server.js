const express = require('express');
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const { combine, timestamp, printf } = winston.format;

/* =======================
   DB – POSTGRES (ORM)
======================= */
const { Sequelize, DataTypes } = require('sequelize');

const sequelize = new Sequelize(
  'operations',
  'postgres',
  'docker',
  {
    host: 'postgres',
    port: 5432,
    dialect: 'postgres',
    logging: false
  }
);

const PgOperation = sequelize.define('operation', {
  rawid: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: false // FIXED: Turned off because DB table doesn't have a sequence
  },
  flavor: DataTypes.STRING,
  operation: DataTypes.STRING,
  result: DataTypes.INTEGER,
  arguments: DataTypes.STRING
}, {
  tableName: 'operations',
  timestamps: false
});

/* =======================
   DB – MONGO (ODM)
======================= */
const mongoose = require('mongoose');

// Connect to Mongo
mongoose.connect('mongodb://mongo/calculator')
  .then(() => console.log('Connected to Mongo'))
  .catch(err => console.error('Mongo Connection Error:', err));

const MongoOperationSchema = new mongoose.Schema({
  rawid: Number,
  flavor: String,
  operation: String,
  result: Number,
  arguments: String
});

const MongoOperation = mongoose.model('calculator', MongoOperationSchema);

/* =======================
   EXPRESS APP
======================= */
const app = express();
const PORT = 8496;
app.use(express.json());

/* =======================
   GLOBAL STATE
======================= */
let requestCounter = 0;
const stack = [];

/* =======================
   CALCULATOR OPERATIONS
======================= */
function factorial(n) {
  if (n < 0) throw new Error("Factorial not defined for negative numbers");
  let res = 1;
  for (let i = 2; i <= n; i++) res *= i;
  return res;
}

const operations = {
  plus:   { fn: (a, b) => a + b, args: 2 },
  minus:  { fn: (a, b) => a - b, args: 2 },
  times:  { fn: (a, b) => a * b, args: 2 },
  divide: {
    fn: (a, b) => {
      if (b === 0) throw new Error("Error while performing operation Divide: division by 0");
      return Math.trunc(a / b);
    },
    args: 2
  },
  pow:  { fn: (a, b) => Math.trunc(Math.pow(a, b)), args: 2 },
  abs:  { fn: (a) => Math.abs(a), args: 1 },
  fact: { fn: (a) => factorial(a), args: 1 }
};

function getOperation(name) {
  return operations[name?.toLowerCase()] || null;
}

/* =======================
   SAVE OPERATION TO DBS
======================= */
async function saveOperation(flavor, operation, args, result) {
  // FIXED: Manually calculate the ID because Postgres won't do it automatically
  const count = await PgOperation.count();
  const newId = count + 1;

  // 1. Save to Postgres explicitly with the new ID
  await PgOperation.create({
    rawid: newId,
    flavor,
    operation,
    arguments: JSON.stringify(args),
    result
  });

  // 2. Save to Mongo with the SAME ID
  await MongoOperation.create({
    rawid: newId,
    flavor,
    operation,
    arguments: JSON.stringify(args),
    result
  });
}

/* =======================
   LOGGING
======================= */
const logsDir = path.join(__dirname, 'logs');
try {
  if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir);
} catch (e) {
  console.error("Could not create logs directory, proceeding without file logging.");
}

const logFormat = printf(({ timestamp, level, message, requestNumber }) =>
  `${timestamp} ${level.toUpperCase()}: ${message} | request #${requestNumber}`
);

const logger = winston.createLogger({
  level: 'info',
  format: combine(timestamp({ format: 'DD-MM-YYYY HH:mm:ss.SSS' }), logFormat),
  transports: [
    new winston.transports.Console(),
    ...(fs.existsSync(logsDir) ? [new winston.transports.File({ filename: path.join(logsDir, 'server.log') })] : [])
  ]
});

/* =======================
   REQUEST LOGGER
======================= */
app.use((req, res, next) => {
  requestCounter++;
  logger.info({
    message: `Incoming request | resource: ${req.path} | HTTP Verb ${req.method}`,
    requestNumber: requestCounter
  });
  next();
});

/* =======================
   ENDPOINTS
======================= */

// Health
app.get('/calculator/health', (req, res) => {
  res.status(200).send('OK');
});

// Independent calculation
app.post('/calculator/independent/calculate', async (req, res) => {
  const { arguments: args, operation } = req.body;
  const op = getOperation(operation);

  if (!op)
    return res.status(409).json({ errorMessage: `Error: unknown operation: ${operation}` });

  if (args.length !== op.args)
    return res.status(409).json({
      errorMessage: `Error: Operation ${operation} requires ${op.args} arguments but got ${args.length}`
    });

  try {
    const result = op.fn(...args);
    await saveOperation("INDEPENDENT", operation, args, result);
    res.status(200).json({ result });
  } catch (err) {
    res.status(409).json({ errorMessage: `Error: ${err.message}` });
  }
});

// Stack size
app.get('/calculator/stack/size', (req, res) => {
  res.status(200).json({ result: stack.length });
});

// Push arguments
app.put('/calculator/stack/arguments', (req, res) => {
  stack.push(...req.body.arguments);
  res.status(200).json({ result: stack.length });
});

// Stack operation
app.get('/calculator/stack/operate', async (req, res) => {
  const { operation } = req.query;
  const op = getOperation(operation);

  if (!op)
    return res.status(409).json({ errorMessage: `Error: unknown operation: ${operation}` });

  if (stack.length < op.args)
    return res.status(409).json({
      errorMessage: `Error: cannot implement operation ${operation}. It requires ${op.args} arguments and the stack has only ${stack.length} arguments`
    });

  const args = stack.splice(-op.args).reverse();

  try {
    const result = op.fn(...args);
    await saveOperation("STACK", operation, args, result);
    res.status(200).json({ result });
  } catch (err) {
    stack.push(...args.reverse());
    res.status(409).json({ errorMessage: `Error: ${err.message}` });
  }
});

// Pop arguments
app.delete('/calculator/stack/arguments', (req, res) => {
  const count = parseInt(req.query.count, 10);

  if (isNaN(count) || count <= 0)
    return res.status(400).json({ errorMessage: `Error: invalid count parameter: ${req.query.count}` });

  if (stack.length < count)
    return res.status(409).json({
      errorMessage: `Error: cannot remove ${count} from the stack. It has only ${stack.length} arguments`
    });

  stack.splice(-count);
  res.status(200).json({ result: stack.length });
});

// History (DB FETCH)
app.get('/calculator/history', async (req, res) => {
  const { flavor, persistenceMethod } = req.query;

  if (!['POSTGRES', 'MONGO'].includes(persistenceMethod))
    return res.status(400).json({ errorMessage: 'Invalid persistenceMethod' });

  if (persistenceMethod === 'POSTGRES') {
    const where = flavor ? { flavor: flavor.toUpperCase() } : {};
    const rows = await PgOperation.findAll({ where, order: [['rawid', 'ASC']] });

    return res.json({
      result: rows.map(r => ({
        id: r.rawid,
        flavor: r.flavor,
        operation: r.operation,
        arguments: JSON.parse(r.arguments),
        result: r.result
      }))
    });
  }

  if (persistenceMethod === 'MONGO') {
    const query = flavor ? { flavor: flavor.toUpperCase() } : {};
    const rows = await MongoOperation.find(query).sort({ rawid: 1 });

    return res.json({
      result: rows.map(r => ({
        id: r.rawid,
        flavor: r.flavor,
        operation: r.operation,
        arguments: JSON.parse(r.arguments),
        result: r.result
      }))
    });
  }
});

/* =======================
   START SERVER
======================= */
app.listen(PORT, async () => {
  try {
    await sequelize.authenticate();
    console.log('Connected to Postgres');
    console.log(`Calculator server running on port ${PORT}`);
  } catch (error) {
    console.error('Unable to connect to the database:', error);
  }
});