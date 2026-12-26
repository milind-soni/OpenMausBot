cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.218"
  sha256 arm:   "50d2d5fe1ef5f5dcf4b7fa3d62aca3a827c1ac2c6a601d8ae651718aa303d224",
         intel: "44983d64893a0e1f7e2e36c11964c14f729c4d09f0c66f327f026820a087f5c1"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
