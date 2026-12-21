declare module 'csstype' {
  export interface Properties<TLength = string | number, TTime = string> {
    [index: string]: string | number | undefined
  }
  export interface PropertiesHyphen<TLength = string | number, TTime = string> {
    [index: string]: string | number | undefined
  }
}
