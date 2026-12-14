'use strict';

// Minimal shim for internal/worker/io. There are no worker threads, so there
// are no message ports. The WHATWG stream classes take MessageChannel from
// here, and use it only to transfer a stream to another thread.

class MessageChannel {
  constructor() {
    const { lazyDOMException } = require('internal/util');
    throw lazyDOMException(
      'MessageChannel is not supported in hermes-node', 'NotSupportedError');
  }
}

module.exports = {
  MessageChannel,
};
