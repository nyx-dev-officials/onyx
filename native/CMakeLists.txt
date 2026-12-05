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

add_library(onyx_core SHARED src/onyx_core.cc)

target_include_directories(onyx_core PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}
  ${CMAKE_SOURCE_DIR}/../node_modules/node-addon-api
  ${CMAKE_SOURCE_DIR}/../node_modules/node-addon-api/../node-api-headers/include
)

target_compile_definitions(onyx_core PRIVATE
  NAPI_DISABLE_CPP_EXCEPTIONS
  UNICODE
  _UNICODE
  NOMINMAX
  WIN32_LEAN_AND_MEAN
)

target_link_libraries(onyx_core PRIVATE psapi advapi32 kernel32)

# Node resolves addons by extension; CMake names them onyx_core.dll otherwise.
set_target_properties(onyx_core PROPERTIES PREFIX "" OUTPUT_NAME "onyx_core")
if(MSVC)
  set_target_properties(onyx_core PROPERTIES SUFFIX ".node")
  target_compile_options(onyx_core PRIVATE /EHsc /W3)
  # Delayed-load the N-API symbols from the host executable.
  set_property(TARGET onyx_core PROPERTY LINK_OPTIONS
    "/DELAYLOAD:node.exe /DELAYLOAD:electron.exe")
endif()
