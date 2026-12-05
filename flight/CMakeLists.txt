cmake_minimum_required(VERSION 3.16)
project(eclipseos_flight CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()
add_compile_options(-Wall -Wextra)

# Shared flight library: IPC (QNX native or POSIX fallback), real-time helpers, protocol.
add_library(eclipse_common STATIC
  src/protocol.cpp
  src/rt.cpp
  src/ipc_qnx.cpp
  src/ipc_posix.cpp)
target_include_directories(eclipse_common PUBLIC include)
if(NOT CMAKE_SYSTEM_NAME STREQUAL "QNX")
  find_package(Threads REQUIRED)
  target_link_libraries(eclipse_common PUBLIC Threads::Threads)
endif()

enable_testing()
add_executable(test_ipc tests/test_ipc.cpp)
target_link_libraries(test_ipc eclipse_common)
add_test(NAME ipc COMMAND test_ipc)
