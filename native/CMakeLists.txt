# onyx_core — the node addon used by the oNyX Electron main process.
#
# Built with plain CMake instead of node-gyp: the hosted Windows runners ship
# a Visual Studio whose version node-gyp's detector does not understand, and
# CMake's MSVC generator does not care.

cmake_minimum_required(VERSION 3.20)
project(onyx_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Node installs headers and node_api.lib next to the executable's include/node.
# ${NODE_INCLUDE_DIR} can be passed in; otherwise derive it from node itself.
if(NOT NODE_INCLUDE_DIR)
  execute_process(COMMAND node -p "require('path').resolve(process.execPath, '..', 'include', 'node')"
    OUTPUT_VARIABLE NODE_INCLUDE_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  message(FATAL_ERROR "node_api.h not found in ${NODE_INCLUDE_DIR}")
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

target_link_libraries(onyx_core PRIVATE psapi advapi32 kernel32)

# napi_* are exported by the host, so link against Node's import library.
file(GLOB NAPI_IMPORT_LIBS "${NODE_INCLUDE_DIR}/../node_api.lib" "${NODE_INCLUDE_DIR}/node_api.lib")
if(NAPI_IMPORT_LIBS)
  target_link_libraries(onyx_core PRIVATE ${NAPI_IMPORT_LIBS})
  message(STATUS "onyx: linking N-API import library ${NAPI_IMPORT_LIBS}")
else()
  message(FATAL_ERROR "node_api.lib not found in ${NODE_INCLUDE_DIR}/..")
endif()

# Node resolves addons by extension; CMake would otherwise name it .dll.
set_target_properties(onyx_core PROPERTIES PREFIX "" OUTPUT_NAME "onyx_core")
if(MSVC)
  set_target_properties(onyx_core PROPERTIES SUFFIX ".node")
  target_compile_options(onyx_core PRIVATE /EHsc /W3)
endif()
