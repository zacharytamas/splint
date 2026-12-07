export class Loader {
  public pubField = (): unknown => 1
  private privField = (): unknown => 2
  protected protField = (): unknown => 3
  #hashField = (): unknown => 4
  fetch(): unknown {
    return 5
  }
}
