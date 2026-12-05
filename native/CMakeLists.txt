# onyx_core — the node addon used by the oNyX Electron main process.
#
# Built with plain CMake instead of node-gyp: the hosted Windows runners ship
# a Visual Studio whose version node-gyp's detector does not understand, and
# CMake's MSVC generator does not care. N-API is resolved through the
# node-addon-api header package installed by npm.

cmake_minimum_required(VERSION 3.20)
project(onyx_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Node ships its own headers next to the executable (node_api.h, js_native_api.h).
# ${NODE_INCLUDE_DIR} can be passed in; otherwise derive it from the node
# executable itself (headers live in <node>/include/node).
if(NOT NODE_INCLUDE_DIR)
  execute_process(COMMAND node -p "require('path').resolve(process.execPath, '..', 'include', 'node')"
    OUTPUT_VARIABLE NODE_INCLUDE_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
endif()
# Prefer node's own headers; fall back to the node-api-headers package, which
# ships the same public N-API headers for installs that do not bundle them.
if(NOT NODE_INCLUDE_DIR OR NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  set(NODE_INCLUDE_DIR "${CMAKE_SOURCE_DIR}/../node_modules/node-api-headers/include")
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  message(FATAL_ERROR "node_api.h not found; set -DNODE_INCLUDE_DIR=<dir containing node_api.h>")
endif()
message(STATUS "onyx: using N-API headers from ${NODE_INCLUDE_DIR}")

add_library(onyx_core SHARED src/onyx_core.cc)

target_include_directories(onyx_core PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}
  ${CMAKE_SOURCE_DIR}/../node_modules/node-addon-api
  ${NODE_INCLUDE_DIR}
)

target_compile_definitions(onyx_core PRIVATE
  NAPI_DISABLE_CPP_EXCEPTIONS
  UNICODE
  _UNICODE
  NOMINMAX
  WIN32_LEAN_AND_MEAN
)

target_link_libraries(onyx_core PRIVATE psapi advapi32 kernel32 delayimp)

# napi_* symbols live in the host (node.exe / electron.exe), not in a library.
# The node-api-headers package ships the delay-load hooks that bind them at
# runtime; without it every N-API call is an unresolved external.
if(MSVC)
  set(NAPI_HOOKS_DIR "${CMAKE_SOURCE_DIR}/../node_modules/node-api-headers")
  if(EXISTS "${NAPI_HOOKS_DIR}/src/napi_dll_load.cc")
    target_sources(onyx_core PRIVATE "${NAPI_HOOKS_DIR}/src/napi_dll_load.cc")
  endif()
  file(GLOB NAPI_LIB_CANDIDATES "${NAPI_HOOKS_DIR}/**/delayimp.lib" "${NAPI_HOOKS_DIR}/**/node.lib")
  if(NAPI_LIB_CANDIDATES)
    target_link_libraries(onyx_core PRIVATE ${NAPI_LIB_CANDIDATES})
  endif()
endif()

# Node resolves addons by extension; CMake names them onyx_core.dll otherwise.
set_target_properties(onyx_core PROPERTIES PREFIX "" OUTPUT_NAME "onyx_core")
if(MSVC)
  set_target_properties(onyx_core PROPERTIES SUFFIX ".node")
  target_compile_options(onyx_core PRIVATE /EHsc /W3)
  # Delayed-load the N-API symbols from the host executable.
  set_property(TARGET onyx_core PROPERTY LINK_OPTIONS "/DELAYLOAD:node.exe")
endif()
