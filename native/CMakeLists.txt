# onyx_core — the node addon used by the oNyX Electron main process.
#
# Built with plain CMake instead of node-gyp: the hosted Windows runners ship
# a Visual Studio whose version node-gyp's detector does not understand, and
# CMake's MSVC generator does not care.

cmake_minimum_required(VERSION 3.20)
project(onyx_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Point at a Node headers directory that contains node_api.h (node-gyp installs
# one, as does scripts/build-native.js). The import library is passed in
# separately because node.lib lives in win-x64, not next to the headers.
if(NOT NODE_INCLUDE_DIR)
  message(FATAL_ERROR "pass -DNODE_INCLUDE_DIR=<dir containing node_api.h>")
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  message(FATAL_ERROR "node_api.h not found in ${NODE_INCLUDE_DIR}")
endif()

set(NAPI_LIB "${NODE_LIB}")
if(NOT NAPI_LIB)
  # Fallback for a manually configured build: accept node_api.lib or node.lib
  # next to the headers or anywhere in the version root (win-x64/node.lib).
  foreach(candidate "${NODE_INCLUDE_DIR}/node_api.lib" "${NODE_INCLUDE_DIR}/../node_api.lib"
                    "${NODE_INCLUDE_DIR}/node.lib" "${NODE_INCLUDE_DIR}/../node.lib"
                    "${NODE_INCLUDE_DIR}/../../win-x64/node.lib"
                    "${NODE_INCLUDE_DIR}/../win-x64/node.lib")
    if(NOT NAPI_LIB AND EXISTS "${candidate}")
      set(NAPI_LIB "${candidate}")
    endif()
  endforeach()
  if(NOT NAPI_LIB)
    file(GLOB_RECURSE _napi_probe "${NODE_INCLUDE_DIR}/../*.lib")
    foreach(candidate ${_napi_probe})
      if(NOT NAPI_LIB AND candidate MATCHES "[/\\\\]node(_api)?\\.lib$")
        set(NAPI_LIB "${candidate}")
      endif()
    endforeach()
  endif()
endif()
if(NOT NAPI_LIB OR NOT EXISTS "${NAPI_LIB}")
  message(FATAL_ERROR "N-API import library not found (pass -DNODE_LIB=<path to node.lib>)")
endif()
message(STATUS "onyx: N-API import library ${NAPI_LIB}")

add_library(onyx_core SHARED src/onyx_core.cc src/win_delay_load_hook.cc)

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

target_link_libraries(onyx_core PRIVATE psapi advapi32 kernel32 delayimp "${NAPI_LIB}")

# node.lib imports napi_* from a module named node.exe. The host that actually
# loads this addon is electron.exe (or the packaged executable), so the imports
# must be delayed and resolved against the process image by the hook in
# src/win_delay_load_hook.cc. Without this, require() terminates Electron
# instead of raising an error. This is the CMake equivalent of node-gyp's
# DelayLoadDLLs/:node.exe setup.
if(MSVC)
  target_link_options(onyx_core PRIVATE "/DELAYLOAD:node.exe")
endif()

set_target_properties(onyx_core PROPERTIES PREFIX "" OUTPUT_NAME "onyx_core")
if(MSVC)
  set_target_properties(onyx_core PROPERTIES SUFFIX ".node")
  target_compile_options(onyx_core PRIVATE /EHsc /W3)
endif()
