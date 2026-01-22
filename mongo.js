const mongoose = require('mongoose');

mongoose.connect('mongodb://mongo/calculator');

const OperationSchema = new mongoose.Schema({
  rawid: Number,
  flavor: String,
  operation: String,
  result: Number,
  arguments: String
});

const Operation = mongoose.model('calculator', OperationSchema);

module.exports = { Operation };
