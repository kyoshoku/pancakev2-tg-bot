#!/bin/bash

# Enable garbage collection and increase memory limit with additional optimizations
node --expose-gc --max-old-space-size=1024 --max-semi-space-size=128 --optimize-for-size src/index.js
