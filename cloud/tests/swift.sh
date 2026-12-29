#!/bin/bash
set -eu
mkdir -p dist
swiftc -swift-version 6 -parse-as-library -o dist/contract tests/Contract.swift ../ios/Packages/ArtideckKit/Sources/ArtideckKit/{*,*/*}.swift
SWIFT_CONTRACT=1 node --test tests/api.test.mjs
