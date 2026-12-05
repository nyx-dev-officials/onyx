# onyx_core — the node addon used by the oNyX Electron main process.
#
# Built with plain CMake instead of node-gyp: the hosted Windows runners ship
# a Visual Studio whose version node-gyp's detector does not understand, and
# CMake's MSVC generator does not care.

cmake_minimum_required(VERSION 3.20)
project(onyx_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Point at a Node headers directory that contains node_api.h and node_api.lib
# (node-gyp installs one). Without it the addon cannot be built.
if(NOT NODE_INCLUDE_DIR)
  message(FATAL_ERROR "pass -DNODE_INCLUDE_DIR=<dir with node_api.h + node_api.lib>")
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  message(FATAL_ERROR "node_api.h not found in ${NODE_INCLUDE_DIR}")
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.lib")
  message(FATAL_ERROR "node_api.lib not found in ${NODE_INCLUDE_DIR}")
endif()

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

target_link_libraries(onyx_core PRIVATE psapi advapi32 kernel32 "${NODE_INCLUDE_DIR}/node_api.lib")

set_target_properties(onyx_core PROPERTIES PREFIX "" OUTPUT_NAME "onyx_core")
if(MSVC)
  set_target_properties(onyx_core PROPERTIES SUFFIX ".node")
  target_compile_options(onyx_core PRIVATE /EHsc /W3)
endif()
